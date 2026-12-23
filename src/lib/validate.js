'use strict';
// Trusted validators. Models produce candidates; these functions decide.
// Every error string is written for the repair prompt: it names the exact
// field and what to change.
const fs = require('node:fs');
const path = require('node:path');
const { sha256, sha256Value } = require('./util');
const { validateAgainst } = require('./schema');
const git = require('./git');
const { readInput, revisionDir } = require('./freeze');
const { checkRole, guaranteeOf, siteRef } = require('./viewpoint-checks');
const { resolveAnchor, hunkAnchors } = require('./anchors');
const { grounderEnabled, groundCodeEvidence, autoAnchorCoverageRow } = require('./grounder');

// Finding categories that are advice, not defects (see canonicalizeCandidate).
const SUGGESTION = new Set(['test_gap', 'process']);

// The coverage rows a unit's packet answers. The free review (hunt) reads
// the whole change and answers one row; its files stay in covers so a new
// push that touches them re-runs it.
function coverageIds(unit) {
  if (unit.context_pairs) return [...unit.covers,...unit.context_pairs.map(p=>p.id)];
  if (unit.hunt) return unit.covers.filter((c) => c.startsWith('viewpoint:'));
  return unit.covers.filter((c) => c.startsWith('file:') || c.startsWith('viewpoint:'));
}

const MAX_RANGE = 200;
const END_SLACK = 5;

function splitLines(text) {
  const lines = String(text).split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function collapse(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

// Read access to everything a citation may point at, bound to one context.
function makeSources(runDir, context) {
  const lineCache = new Map();
  const cached = (key, load) => {
    if (!lineCache.has(key)) {
      const text = load();
      lineCache.set(key, text == null ? null : splitLines(text));
    }
    return lineCache.get(key);
  };
  const dir = revisionDir(runDir, context.context_id);
  const checkpoints = unit=>require('./reviewer-checkpoints').own(runDir,context,unit);
  return {
    context,
    checkpoints,
    code(file, revision = 'reviewed', repo = null, sourceRefId = null) {
      if (repo) {
        const r = (context.source.related || []).find((x) => x.name === repo);
        const sha = require('./related').evidenceSha(r, sourceRefId);
        if (!sha) return null;
        return cached(`code\0${repo}\0${sha}\0${file}`, () => git.showFile(r.dir, sha, file));
      }
      const rev = revision === 'base' ? context.source.base_sha : context.source.head_sha;
      return cached(`code\0${rev}\0${file}`, () => git.showFile(context.source.checkout, rev, file));
    },
    input(id) {
      return cached(`input\0${id}`, () => readInput(runDir, context, id));
    },
    artifact(rel) {
      const abs = path.resolve(dir, rel);
      if (!abs.startsWith(path.resolve(dir) + path.sep)) return null;
      return cached(`artifact\0${rel}`, () => (fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null));
    },
    artifactSha(rel) {
      const abs = path.resolve(dir, rel);
      return fs.existsSync(abs) ? sha256(fs.readFileSync(abs)) : null;
    },
    inputIds() {
      return context.inputs.map((i) => i.id);
    },
    relatedNames() {
      return (context.source.related || []).map((x) => x.name);
    },
    // Hunk ids of the frozen review.patch (verified with the context).
    anchors() {
      if (!lineCache.has('anchors')) {
        const file = path.join(dir, 'review.patch');
        lineCache.set('anchors', fs.existsSync(file) ? hunkAnchors(fs.readFileSync(file, 'utf8')) : []);
      }
      return lineCache.get('anchors');
    },
    policyText() {
      return cached('policy-all', () =>
        context.inputs
          .filter((i) => i.kind === 'policy')
          .map((i) => readInput(runDir, context, i.id))
          .join('\n'),
      ).join('\n');
    },
  };
}

const MIN_ELLIPSIS_FRAGMENT_ALNUM = 8;
const MAX_ELLIPSIS_LINE_GAP = 20;

function hasSubstance(quote) {
  return /[\p{L}\p{N}]/u.test(quote);
}

function alnumCount(s) {
  return (String(s).match(/[\p{L}\p{N}]/gu) || []).length;
}

function collapseWithLineMap(region) {
  const chars = [];
  const lineAt = [];
  let line = 0;
  let inSpace = true;
  for (let i = 0; i < region.length; i += 1) {
    const ch = region[i];
    if (ch === '\n') {
      line += 1;
      if (!inSpace) {
        chars.push(' ');
        lineAt.push(line - 1);
        inSpace = true;
      }
    } else if (/\s/.test(ch)) {
      if (!inSpace) {
        chars.push(' ');
        lineAt.push(line);
        inSpace = true;
      }
    } else {
      chars.push(ch);
      lineAt.push(line);
      inSpace = false;
    }
  }
  while (chars.length && chars[chars.length - 1] === ' ') {
    chars.pop();
    lineAt.pop();
  }
  return { text: chars.join(''), lineAt };
}

function fragmentsInOrder(region, quote) {
  const fragments = String(quote).split(/\.\.\.|…/).map(collapse).filter(Boolean);
  if (fragments.length < 2) return false;
  if (fragments.some((f) => alnumCount(f) < MIN_ELLIPSIS_FRAGMENT_ALNUM)) return false;
  const { text, lineAt } = collapseWithLineMap(String(region));
  let from = 0;
  let prevEndLine = null;
  for (const f of fragments) {
    const at = text.indexOf(f, from);
    if (at < 0) return false;
    const startLine = lineAt[at];
    const endLine = lineAt[at + f.length - 1];
    if (prevEndLine != null && startLine - prevEndLine > MAX_ELLIPSIS_LINE_GAP) return false;
    prevEndLine = endLine;
    from = at + f.length;
  }
  return true;
}

// A model reading UTF-8 through a console in another codepage (Windows
// PowerShell 5.1 Get-Content) sees "—" as "�?\"" or "â€”" and copies that.
// Each run of non-ASCII text in the file then stands for one garbled run in
// the quote (starting with a non-ASCII character); all ASCII stays verbatim.
const MARK = '\u0001';
function garbledMatches(region, quote) {
  if (!/[^\x00-\x7f]/.test(region) || !/[^\x00-\x7f]/.test(quote)) return false;
  const r = region.replace(/[^\x00-\x7f]+/g, MARK);
  const q = quote.replace(/[^\x00-\x7f](?:[^\x00-\x7f]|[?"'<])*/g, MARK);
  return q.includes(MARK) && /[\p{L}\p{N}]/u.test(q) && r.includes(q);
}

// Told to copy the garbage verbatim, a model swaps in an ASCII look-alike
// ("-" for "—", "Gia" for "Giá"), or the console already showed "?" for a
// letter its codepage lacks ("C?ng" for "Cổng"). Where the cited lines hold
// non-ASCII text, letters and digits (accents removed) must still appear in
// order, a "?" or non-ASCII character standing for at most two of them.
// Keep ASCII operators: a nearby non-ASCII comment must not make a
// reversed comparison or amount sign pass. Ignore other punctuation.
function fold(s) {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');
}
// Preserve the original alphanumeric threshold even when operators separate
// wildcard runs. Only the second pass may reject an otherwise eligible match.
function foldedStatus(region, quote) {
  if (!foldedMatches(region, quote, false)) return null;
  return foldedMatches(region, quote, true) ? 'folded' : 'operator_conflict';
}
function foldedMatches(region, quote, keepOperators) {
  const operator = /[!%&*+\-/<=>^|~]/;
  const text = fold(region);
  const compact = s => keepOperators
    ? s.replace(/[^A-Za-z0-9!%&*+\-/<=>^|~]/g, '')
    : s.replace(/[^A-Za-z0-9]/g, '');
  let pattern = '';
  let literals = 0;
  let wild = 0;
  for (const ch of fold(quote)) {
    if (/[A-Za-z0-9]/.test(ch)) {
      pattern += ch;
      literals += 1;
    } else if (keepOperators && operator.test(ch)) {
      pattern += escapeRegExp(ch);
    } else if ((ch === '?' || ch > '\x7f') && !pattern.endsWith('}')) {
      pattern += '[A-Za-z0-9]{0,2}';
      wild += 1;
    }
  }
  if (literals < 8 || literals < 3 * wild) return false;
  const re = new RegExp(pattern);
  if (re.test(compact(text))) return true;
  // Common text approximations of a Unicode dash or arrow.
  return /[–—→]/.test(text) && re.test(compact(text.replace(/[–—]/g, '-').replace(/→/g, '->')));
}

function regionMatches(region, quote) {
  if (region.includes(quote)) return 'exact';
  const r = collapse(region);
  const q = collapse(quote);
  if (q && r.includes(q)) return 'whitespace';
  if (fragmentsInOrder(region, quote)) return 'ellipsis';
  if (garbledMatches(r, q)) return 'mojibake';
  if (/[^\x00-\x7f]/.test(r) && foldedStatus(r, q) === 'folded') return 'folded';
  return null;
}

// Does `quote` occur in lines[start..end] (1-based, inclusive)? Fallbacks, in
// order: exact, whitespace-collapsed, ellipsis fragments in order, then the
// end line extended by up to END_SLACK lines (start stays pinned) — models
// routinely under-count the last line of a multi-line quote.
function quoteMatchesAt(lines, start, end, quote) {
  const q = String(quote).replace(/\r\n/g, '\n');
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    return { ok: false, error: `invalid line range ${start}-${end}` };
  }
  if (start > lines.length) return { ok: false, error: `start_line ${start} is past the end of the file (${lines.length} lines)` };
  if (end - start > MAX_RANGE) return { ok: false, error: `range ${start}-${end} exceeds ${MAX_RANGE} lines; cite a narrower range` };
  if (!hasSubstance(q)) return { ok: false, error: 'quote has no letters or digits; quote meaningful code' };
  const last = Math.min(end, lines.length);
  const how = regionMatches(lines.slice(start - 1, last).join('\n'), q);
  if (how) return { ok: true, how };
  for (let e = last + 1; e <= Math.min(last + END_SLACK, lines.length); e += 1) {
    const slack = regionMatches(lines.slice(start - 1, e).join('\n'), q);
    if (slack) return { ok: true, how: `${slack}+end_slack` };
  }
  return { ok: false, error: `quote not found at lines ${start}-${end}` };
}

// 1-based start lines where `quote` matches a window of its own height.
function locateQuote(lines, quote) {
  const q = String(quote).replace(/\r\n/g, '\n');
  const height = q.split('\n').length;
  const hits = [];
  for (let i = 0; i + height <= lines.length; i += 1) {
    if (regionMatches(lines.slice(i, i + height).join('\n'), q)) hits.push(i + 1);
    if (hits.length > 1) break;
  }
  return { hits, height };
}

// Start lines of `quote` that lie wholly inside lines from..to (1-based).
function locateWithin(lines, quote, from, to) {
  const q = String(quote).replace(/\r\n/g, '\n');
  const height = q.split('\n').length;
  const last = Math.min(to, lines.length);
  const hits = [];
  for (let i = Math.max(1, from); i + height - 1 <= last; i += 1) {
    if (regionMatches(lines.slice(i - 1, i - 1 + height).join('\n'), q)) hits.push(i);
  }
  return { hits, height };
}

// A whitespace match can span more source lines than the model copied.
// Count occurrences in the same bounded window, including ones of different heights.
function locateSlack(lines, ev, how) {
  const from = ev.start_line, to = ev.end_line + END_SLACK;
  if (ev.kind !== 'code' || how !== 'whitespace+end_slack') {
    return locateWithin(lines, ev.quote, from, to);
  }
  const { text, lineAt } = collapseWithLineMap(lines.slice(from - 1, to).join('\n'));
  const q = collapse(ev.quote);
  const first = text.indexOf(q);
  if (first < 0) return { hits: [] };
  const start = lineAt[first], end = lineAt[first + q.length - 1];
  const hits = [from + start];
  const next = text.indexOf(q, first + 1);
  if (next >= 0) hits.push(from + lineAt[next]);
  return { hits, height: end - start + 1 };
}

function linesFor(ev, sources) {
  if (ev.kind === 'code') return ev.repo ? sources.code(ev.path, 'reviewed', ev.repo, ev.source_ref_id) : sources.code(ev.path, ev.revision);
  if (ev.kind === 'input') return sources.input(ev.path);
  return sources.artifact(ev.path);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findPolicyViewpointSource(sources, vpId) {
  if (!sources || !sources.context || !Array.isArray(sources.context.inputs) || !sources.input) return null;
  const lineRe = new RegExp(`^\\s*-\\s*${escapeRegExp(vpId)}\\s*:`);
  for (const inp of sources.context.inputs) {
    if (!inp || inp.kind !== 'policy') continue;
    const lines = sources.input(inp.id);
    if (!Array.isArray(lines)) continue;
    let idx = lines.findIndex((l) => lineRe.test(l));
    if (idx < 0) idx = lines.findIndex((l) => l.includes(vpId));
    if (idx >= 0) {
      return { kind: 'input', path: inp.id, start_line: idx + 1, end_line: idx + 1, quote: lines[idx] };
    }
  }
  return null;
}

const OVERLAP_WINDOW = 15;
function findingOverlapsViewpoint(f, v, unit) {
  const fCode = (f && Array.isArray(f.evidence) ? f.evidence : []).filter((ev) => ev && ev.kind === 'code' && !ev.repo);
  if (!fCode.length) return false;
  const vCode = (v && Array.isArray(v.evidence) ? v.evidence : []).filter((ev) => ev && ev.kind === 'code' && !ev.repo);
  for (const fe of fCode) {
    if (vCode.some((ve) => ve.path === fe.path && fe.start_line <= ve.end_line + OVERLAP_WINDOW && ve.start_line <= fe.end_line + OVERLAP_WINDOW)) {
      return true;
    }
  }
  const sites = (unit && unit.check_sites && v && unit.check_sites[v.viewpoint]) || [];
  for (const fe of fCode) {
    if (sites.some((s) => s.path === fe.path && fe.start_line <= s.line + OVERLAP_WINDOW && s.line <= fe.end_line + OVERLAP_WINDOW)) {
      return true;
    }
  }
  return false;
}

// Canonicalize before validate: re-anchor a quote that occurs at exactly one
// place in the cited file, drop sha256 values models invent for code/input
// evidence, and strip decorations around requirement ids. Frozen input formatting can be restored
// before literal validation. Returns the list of changes made.
function canonicalizeCandidate(candidate, sources, unit = null, options = {}) {
  const changes = [];
  const groundedPreQuotes = new Map();
  const materializer = require('./evidence-materializer');
  const allowSet = Array.isArray(options.allowedPaths) ? new Set(options.allowedPaths) : null;
  const atToPtr = (at) => String(at || '').replace(/^\$/, '').replace(/\[(\d+)\]/g, '/$1').replace(/\./g, '/');
  const isAllowedPtr = (ptr) => !allowSet || allowSet.has(ptr) || [...allowSet].some((a) => ptr.startsWith(a + '/'));
  const canMutateSpan = (at) => {
    if (!options.preserveEvidence) return true;
    const ptr = atToPtr(at);
    return isAllowedPtr(ptr) || (isAllowedPtr(ptr + '/start_line') && isAllowedPtr(ptr + '/end_line'));
  };
  const fixEvidence = (ev, at, callerId) => {
    if (!ev || typeof ev !== 'object') return;
    if ((ev.kind === 'code' || ev.kind === 'input') && 'sha256' in ev) {
      delete ev.sha256;
      changes.push(`${at}: dropped sha256 (only artifact evidence carries one)`);
    }
    // Strict structured outputs make every field present; a revision on
    // non-code evidence carries no meaning, so it is dropped, not rejected.
    if (ev.kind !== 'code' && 'revision' in ev) {
      delete ev.revision;
      changes.push(`${at}: dropped revision (only code evidence has one)`);
    }
    if (typeof ev.path === 'string' && ev.kind === 'code') {
      const cleaned = ev.path.replace(/\\/g, '/').replace(/^\.\//, '');
      if (cleaned !== ev.path) {
        ev.path = cleaned;
        changes.push(`${at}: normalized path`);
      }
      // Strip empty/whitespace repo or a self-repo tag that models occasionally
      // emit for files in the reviewed checkout (not one of the configured
      // related repositories).
      if (typeof ev.repo === 'string') {
        if (!ev.repo.trim()) {
          delete ev.repo;
          changes.push(`${at}.repo: dropped empty repo`);
        } else if (sources && typeof sources.code === 'function') {
          const relatedNames = typeof sources.relatedNames === 'function'
            ? sources.relatedNames()
            : ((sources.context && sources.context.source && sources.context.source.related) || []).map((r) => r.name);
          if (!relatedNames.includes(ev.repo) && sources.code(ev.path, ev.revision)) {
            const badRepo = ev.repo;
            delete ev.repo;
            changes.push(`${at}.repo: dropped "${badRepo}" (local repository code evidence omits repo)`);
          }
        }
      }
    }
    // A shortened input id ("evidence", "inputs/plan.txt") that names exactly
    // one frozen input. Measured with `arw retro`: the most repeated reason
    // for repairs on real runs. The quote is still checked against it.
    if (ev.kind === 'input' && typeof ev.path === 'string' && sources && sources.inputIds) {
      const ids = sources.inputIds();
      if (!ids.includes(ev.path)) {
        const bare = ev.path.replace(/^inputs?[/:]/, '').replace(/\.txt$/, '');
        const hits = ids.includes(bare) ? [bare] : ids.filter((id) => id.startsWith(`${bare}-`));
        if (bare && hits.length === 1) {
          changes.push(`${at}.path: "${ev.path}" -> "${hits[0]}"`);
          ev.path = hits[0];
        }
      }
    }
    if (typeof ev.quote !== 'string' || typeof ev.path !== 'string') return;
    if (ev.kind === 'input' && /^\s*\d+\| /m.test(ev.quote)) {
      ev.quote = ev.quote.replace(/^\s*\d+\| /gm, '');
      changes.push(`${at}.quote: removed line-number prefixes`);
    }
    const lines = linesFor(ev, sources);
    if (!lines) return;
    if (ev.kind === 'input' && ev.path === 'evidence-pack') {
      const mat = materializer.materializePackQuote(ev, lines);
      if (mat.applied && (mat.rule === 'PACK_LIST_BULLET' || mat.rule === 'PACK_LIST_LANGUAGE_TAGS') &&
          options.preserveEvidence && (!allowSet || !isAllowedPtr(atToPtr(at) + '/quote'))) return;
      if (mat.applied && mat.rule === 'PACK_LIST_BULLET') {
        ev.quote = mat.value;
        changes.push(at + ': removed list bullet from exact evidence-pack row');
        return;
      }
      if (mat.applied) {
        ev.quote = mat.value;
        changes.push(`${at}: materialized evidence-pack trailing tags (${mat.proof.restored_lines} line(s))`);
        return;
      }
    }
    const match = quoteMatchesAt(lines, ev.start_line, ev.end_line, ev.quote);
    if (options.preserveEvidence && !canMutateSpan(at)) return;
    // A quote found only by extending past the cited end line: the cited
    // window (start .. end + END_SLACK) names the place. One occurrence in it
    // gets its real lines; more than one is left for the validator to reject.
    // Occurrences outside the window do not matter: the citation excludes them.
    if (match.ok && String(match.how || '').includes('end_slack')) {
      const { hits, height } = locateSlack(lines, ev, match.how);
      if (hits.length === 1 && height - 1 <= MAX_RANGE &&
          (hits[0] !== ev.start_line || hits[0] + height - 1 !== ev.end_line)) {
        changes.push(`${at}: re-anchored ${ev.start_line}-${ev.end_line} -> ${hits[0]}-${hits[0] + height - 1} (canonicalized)`);
        ev.start_line = hits[0];
        ev.end_line = hits[0] + height - 1;
      }
      return;
    }
    if (match.ok) return;
    // Local ±40-line unique verbatim snap: when a substantial quote (>=12
    // alphanumeric chars) occurs more than once in a large file, snap to the
    // single verbatim occurrence near the cited lines instead of rejecting.
    const LOCAL_SNAP_WINDOW = 40;
    const alnumLen = (ev.quote.match(/[\p{L}\p{N}]/gu) || []).length;
    if (ev.kind === 'code' && Number.isInteger(ev.start_line) && Number.isInteger(ev.end_line) && ev.start_line >= 1 && alnumLen >= 12) {
      const from = Math.max(1, ev.start_line - LOCAL_SNAP_WINDOW);
      const to = Math.min(lines.length, Math.max(ev.end_line, ev.start_line) + LOCAL_SNAP_WINDOW);
      const local = locateWithin(lines, ev.quote, from, to);
      if (local.hits.length === 1) {
        changes.push(`${at}: re-anchored ${ev.start_line}-${ev.end_line} -> ${local.hits[0]}-${local.hits[0] + local.height - 1} (local ±${LOCAL_SNAP_WINDOW} canonicalized)`);
        ev.start_line = local.hits[0];
        ev.end_line = local.hits[0] + local.height - 1;
        return;
      }
    }
    const { hits, height } = locateQuote(lines, ev.quote);
    // Code must be unambiguous; a frozen input is the same evidence wherever
    // the text repeats, so its first occurrence is as good as any.
    if (hits.length === 1 || (ev.kind === 'input' && hits.length > 1)) {
      changes.push(`${at}: re-anchored ${ev.start_line}-${ev.end_line} -> ${hits[0]}-${hits[0] + height - 1} (canonicalized)`);
      ev.start_line = hits[0];
      ev.end_line = hits[0] + height - 1;
      return;
    }
    if (grounderEnabled() && ev.kind === 'code' && !ev.repo) {
      const grounded = groundCodeEvidence(ev, lines);
      if (grounded.ok) {
        // Shared tokens in nearby code cannot justify dropping a cited call site.
        if (callerId && ev.revision !== 'base') {
          const caller = unit?.impacts?.find(c => c.id === callerId);
          const site = caller?.from;
          if (site && !caller.repo && site.path === ev.path &&
              ev.start_line <= site.line && site.line <= ev.end_line &&
              (grounded.start_line > site.line || grounded.end_line < site.line)) return;
        }
        // Matching identifiers alone cannot justify replacing a conflicting
        // expression. Leave the quote intact for validation and repair.
        const quote = collapse(ev.quote);
        const conflicts = source => foldedStatus(collapse(source), quote) === 'operator_conflict';
        // The token match may have selected only a prefix of the cited span.
        const end = Math.min(ev.end_line, ev.start_line + MAX_RANGE) + END_SLACK;
        const cited = lines.slice(ev.start_line - 1, end).join('\n');
        if (conflicts(cited) || conflicts(grounded.quote)) return;
        const oldQuote = ev.quote;
        const oldStart = ev.start_line;
        const oldEnd = ev.end_line;
        ev.start_line = grounded.start_line;
        ev.end_line = grounded.end_line;
        ev.quote = grounded.quote;
        groundedPreQuotes.set(ev, oldQuote);
        changes.push(`${at}: grounded ${oldStart}-${oldEnd} -> ${grounded.start_line}-${grounded.end_line} (token-anchored verbatim)`);
      }
    }
  };
  const list = (arr, at, callerId) => (Array.isArray(arr) ? arr.forEach((ev, i) => fixEvidence(ev, `${at}[${i}]`, callerId)) : null);
  // Coverage and verdict evidence may cite a diff hunk; the frozen source
  // supplies path, line and quote. An anchor that does not resolve is left
  // for the validator to name.
  const anchors = sources && sources.anchors ? sources.anchors() : null;
  const anchored = (arr, at, callerId) => {
    if (Array.isArray(arr) && anchors) {
      arr.forEach((ev, i) => {
        if (!ev || typeof ev !== 'object' || typeof ev.anchor !== 'string') return;
        const r = resolveAnchor(ev.anchor, anchors, (file, rev) => sources.code(file, rev));
        if (!r.evidence) return;
        changes.push(`${at}[${i}]: anchor ${ev.anchor} -> ${r.evidence.path}:${r.evidence.start_line}`);
        for (const k of Object.keys(ev)) delete ev[k];
        Object.assign(ev, r.evidence);
      });
    }
    list(arr, at, callerId);
  };
  if (!candidate || typeof candidate !== 'object') return changes;
  list(candidate.evidence, '$.evidence');
  if (grounderEnabled() && unit && Array.isArray(candidate.coverage)) {
    const allowed = new Set(coverageIds(unit));
    candidate.coverage = candidate.coverage.filter((c) => {
      if (c && typeof c.id === 'string' && /^viewpoint:(?:CK|PRJ)-/i.test(c.id) && !allowed.has(c.id)) {
        changes.push(`$.coverage: dropped spurious checklist id "${c.id}" (checklist viewpoints belong in viewpoint_verdicts)`);
        return false;
      }
      return true;
    });
  }
  (candidate.coverage || []).forEach((c, i) => {
    anchored(c && c.evidence, `$.coverage[${i}].evidence`);
    if (grounderEnabled() && anchors && c && c.disposition === 'reviewed' && typeof c.id === 'string' && c.id.startsWith('file:')) {
      const file = c.id.slice(5);
      const hasValidFileEv =
        Array.isArray(c.evidence) &&
        c.evidence.some((ev) => {
          if (!ev || ev.kind !== 'code' || ev.repo || ev.path !== file || typeof ev.quote !== 'string') return false;
          const lines = linesFor(ev, sources);
          return Boolean(lines && quoteMatchesAt(lines, ev.start_line, ev.end_line, ev.quote).ok);
        });
      if (!hasValidFileEv) {
        const auto = autoAnchorCoverageRow(c, anchors, sources);
        if (auto.ok) {
          c.evidence = [auto.evidence];
          changes.push(`$.coverage[${i}]: auto-anchored to ${auto.anchorId} (${auto.evidence.path}:${auto.evidence.start_line})`);
        }
      }
    }
  });
  (candidate.item_verdicts || []).forEach((v, i) => anchored(v && v.evidence, `$.item_verdicts[${i}].evidence`));
  // Gap and contradiction items have no expected result: a pass or fail on
  // one is read as "cannot_determine", note and evidence kept.
  const kinds = itemKinds(sources);
  (candidate.item_verdicts || []).forEach((v, i) => {
    const kind = v && kinds.get(v.item);
    if ((kind === 'gap' || kind === 'contradiction') && (v.verdict === 'pass' || v.verdict === 'fail')) {
      changes.push(`$.item_verdicts[${i}].verdict: ${v.verdict} -> cannot_determine (${v.item} is a ${kind} item)`);
      v.verdict = 'cannot_determine';
    }
  });
  if (Array.isArray(candidate.hypothesis_verdicts)) candidate.hypothesis_verdicts.forEach((v,i)=>anchored(v?.evidence, 'hypothesis_verdicts['+i+'].evidence'));
  (candidate.viewpoint_verdicts || []).forEach((v, i) => anchored(v && v.evidence, `$.viewpoint_verdicts[${i}].evidence`));
  (candidate.impact_verdicts || []).forEach((v, i) => anchored(v?.evidence, `$.impact_verdicts[${i}].evidence`, v?.caller));
  (candidate.lead_verdicts || []).forEach((v, i) => anchored(v && v.evidence, `$.lead_verdicts[${i}].evidence`));
  (candidate.overview || []).forEach((f, i) => list(f && f.evidence, `$.overview[${i}].evidence`));
  (candidate.findings || []).forEach((f, i) => {
    if (!f || typeof f !== 'object') return;
    // Test and process remarks are suggestions: P4, outside the verdict.
    if (SUGGESTION.has(f.category) && f.severity !== 'P4') {
      changes.push(`$.findings[${i}].severity: ${f.severity} -> P4 (${f.category} is a suggestion)`);
      f.severity = 'P4';
    }
    list(f.evidence, `$.findings[${i}].evidence`);
    if (
      !options.preserveEvidence &&
      f.fix &&
      f.fix.kind === 'code_change' &&
      typeof f.fix.asis === 'string' &&
      f.fix.asis.trim() &&
      Array.isArray(f.evidence)
    ) {
      const syncedSource = f.evidence.find((ev) => {
        const oldQ = groundedPreQuotes.get(ev);
        return typeof oldQ === 'string' && oldQ.trim() === f.fix.asis.trim();
      });
      if (syncedSource) {
        const reg = regionText(syncedSource, sources);
        if (reg != null && !quoteMatchesAt(splitLines(reg), 1, splitLines(reg).length, f.fix.asis).ok) {
          f.fix.asis = syncedSource.quote;
          changes.push(`$.findings[${i}].fix.asis: synced with verbatim grounded evidence`);
        }
      }
    }
    if (!options.preserveEvidence && Array.isArray(f.evidence) && f.evidence.length > 1) {
      const hasOtherSubstantive = (skipIdx) =>
        f.evidence.some((o, idx) => idx !== skipIdx && o && o.kind === 'code' && typeof o.quote === 'string' && hasSubstance(o.quote));
      const dropIdx = new Set();
      f.evidence.forEach((ev, j) => {
        if (!ev || ev.kind !== 'code' || ev.repo || typeof ev.quote !== 'string' || hasSubstance(ev.quote)) return;
        const lines = linesFor(ev, sources);
        if (lines && Number.isInteger(ev.start_line) && Number.isInteger(ev.end_line) && ev.start_line >= 1 && ev.end_line <= lines.length && ev.end_line >= ev.start_line) {
          const candidates = [];
          if (ev.start_line > 1) candidates.push([ev.start_line - 1, ev.end_line]);
          if (ev.end_line < lines.length) candidates.push([ev.start_line, ev.end_line + 1]);
          for (const [ns, ne] of candidates) {
            if (ne - ns > MAX_RANGE) continue;
            const expanded = lines.slice(ns - 1, ne).join('\n');
            if (hasSubstance(expanded) && regionMatches(expanded, ev.quote)) {
              changes.push(`$.findings[${i}].evidence[${j}]: expanded punctuation-only quote ${ev.start_line}-${ev.end_line} -> ${ns}-${ne}`);
              ev.start_line = ns;
              ev.end_line = ne;
              ev.quote = expanded;
              return;
            }
          }
        }
        if (!f.evidence_links && hasOtherSubstantive(j) && f.evidence.length - dropIdx.size > 1) {
          dropIdx.add(j);
          changes.push(`$.findings[${i}].evidence[${j}]: dropped redundant punctuation-only secondary quote`);
        }
      });
      if (dropIdx.size && !f.evidence_links) f.evidence = f.evidence.filter((_, j) => !dropIdx.has(j));
    }
    if (f.verification) {
      const at = `$.findings[${i}].verification.evidence`;
      list(f.verification.evidence, at);
      // Verification evidence only shows how the reviewer checked; a quote
      // found nowhere in its file is dropped, not a reason to lose the
      // packet. The finding's evidence and authority stay strictly checked.
      if (!options.preserveEvidence && Array.isArray(f.verification.evidence)) {
        f.verification.evidence = f.verification.evidence.filter((ev, j) => {
          if (!ev || typeof ev !== 'object' || ev.anchor !== undefined || (ev.kind !== 'code' && ev.kind !== 'input') || typeof ev.quote !== 'string') return true;
          const lines = linesFor(ev, sources);
          if (!lines || quoteMatchesAt(lines, ev.start_line, ev.end_line, ev.quote).ok) return true;
          changes.push(`${at}[${j}]: dropped, quote not found in ${ev.kind} "${ev.path}"`);
          return false;
        });
      }
    }
    if ((!options.preserveEvidence || isAllowedPtr(`/findings/${i}/evidence_links`)) &&
        unit?.evidence_contract?.refs?.length && f.evidence_links && typeof f.evidence_links === 'object' && Array.isArray(f.evidence)) {
      const l = f.evidence_links;
      if (Array.isArray(l.sources) && Array.isArray(l.supports) && Array.isArray(l.counter_evidence)) {
        const graph = require('./evidence-graph');
        const refsById = new Map(unit.evidence_contract.refs.map((r) => [r.id, r]));
        const selectedSources = l.sources
          .filter((s) => s && typeof s === 'object' && Number.isInteger(s.evidence_index) && s.evidence_index >= 0 && s.evidence_index < f.evidence.length)
          .map((s) => graph.quotedSource(f.evidence[s.evidence_index], sources));
        for (const role of ['supports', 'counter_evidence']) {
          const otherRole = role === 'supports' ? 'counter_evidence' : 'supports';
          for (let k = 0; k < l[role].length; k += 1) {
            const res = materializer.canonicalGraphReference(l[role][k], refsById, selectedSources, graph.linkage, unit.evidence_contract);
            if (!res.applied) continue;
            if (l[role].includes(res.value) || l[otherRole].includes(res.value)) continue;
            l[role][k] = res.value;
            changes.push(`$.findings[${i}].evidence_links.${role}[${k}]: normalized annotated graph reference to ${res.value}`);
          }
        }
      }
    }
    if (f.authority) {
      fixEvidence(f.authority.source, `$.findings[${i}].authority.source`);
      if (f.authority.kind === 'curated_viewpoint' && typeof f.authority.id === 'string' && f.authority.id.trim()) {
        const s = f.authority.source;
        const srcOk = Boolean(s && typeof s === 'object' && s.kind === 'input' && validateEvidence(s, sources, '').length === 0);
        if (!srcOk) {
          const policySource = findPolicyViewpointSource(sources, f.authority.id);
          if (policySource) {
            f.authority.source = policySource;
            changes.push(`$.findings[${i}].authority.source: canonicalized from frozen policy for ${f.authority.id}`);
          }
        }
      }
      const m = typeof f.authority.id === 'string' && f.authority.kind === 'requirement' && f.authority.id.match(/\b(?:AC|I)[1-9][0-9]*\b/);
      if (m && m[0] !== f.authority.id) {
        changes.push(`$.findings[${i}].authority.id: "${f.authority.id}" -> "${m[0]}"`);
        f.authority.id = m[0];
      }
    }
    // Widen an evidence range within +/-15 lines when verbatim fix.asis sits
    // immediately adjacent in the same file (keeps strict git-show invariant).
    if (f.fix && f.fix.kind === 'code_change' && typeof f.fix.asis === 'string' && f.fix.asis.trim() && Array.isArray(f.evidence)) {
      const asis = collapse(f.fix.asis);
      const alreadyIn = f.evidence.some((ev) => ev && ev.kind === 'code' && collapse(regionText(ev, sources)).includes(asis));
      if (!alreadyIn) {
        for (let j = 0; j < f.evidence.length; j += 1) {
          const ev = f.evidence[j];
          if (!ev || ev.kind !== 'code' || ev.repo || !Number.isInteger(ev.start_line) || !Number.isInteger(ev.end_line)) continue;
          const lines = linesFor(ev, sources);
          if (!lines) continue;
          const from = Math.max(1, ev.start_line - OVERLAP_WINDOW);
          const to = Math.min(lines.length, ev.end_line + OVERLAP_WINDOW);
          const { hits, height } = locateWithin(lines, f.fix.asis, from, to);
          if (hits.length === 1) {
            const newStart = Math.min(ev.start_line, hits[0]);
            const newEnd = Math.max(ev.end_line, hits[0] + height - 1);
            if (newEnd - newStart <= MAX_RANGE) {
              changes.push(`$.findings[${i}].evidence[${j}]: widened ${ev.start_line}-${ev.end_line} -> ${newStart}-${newEnd} to include verbatim fix.asis`);
              ev.start_line = newStart;
              ev.end_line = newEnd;
              break;
            }
          }
        }
      }
    }
  });
  // Anti-bug-silencing link: when a viewpoint verdict is "fail" and an
  // overlapping finding already exists under inferred authority, link it to
  // that curated_viewpoint so the repair loop does not pressure the model to
  // flip "fail" to "pass". Conversely, when a finding already cites a
  // curated_viewpoint whose verdict was left as pass/cannot_determine, sync
  // the verdict to "fail".
  if (Array.isArray(candidate.viewpoint_verdicts) && Array.isArray(candidate.findings)) {
    candidate.viewpoint_verdicts.forEach((v, vi) => {
      if (!v || !v.viewpoint || v.verdict === 'fail') return;
      const cited = candidate.findings.some((f) => f && f.authority && f.authority.kind === 'curated_viewpoint' && f.authority.id === v.viewpoint);
      if (cited) {
        changes.push(`$.viewpoint_verdicts[${vi}].verdict: ${v.verdict} -> fail (finding cites curated_viewpoint ${v.viewpoint})`);
        v.verdict = 'fail';
      }
    });
    for (const v of candidate.viewpoint_verdicts) {
      if (!v || v.verdict !== 'fail' || !v.viewpoint) continue;
      const alreadyLinked = candidate.findings.some((f) => f && f.authority && f.authority.kind === 'curated_viewpoint' && f.authority.id === v.viewpoint);
      if (alreadyLinked) continue;
      const idx = candidate.findings.findIndex((f) => f && f.authority && f.authority.kind === 'inferred' && findingOverlapsViewpoint(f, v, unit));
      if (idx < 0) continue;
      const policySource = findPolicyViewpointSource(sources, v.viewpoint);
      if (!policySource) continue;
      candidate.findings[idx].authority = { kind: 'curated_viewpoint', id: v.viewpoint, source: policySource };
      changes.push(`$.findings[${idx}].authority: inferred -> curated_viewpoint ${v.viewpoint} (linked from failed viewpoint verdict)`);
    }
  }
  // Sync recommendation to "findings" whenever a packet reports >= 1 finding.
  if (Array.isArray(candidate.findings) && candidate.findings.length > 0 && typeof candidate.recommendation === 'string' && candidate.recommendation !== 'findings') {
    changes.push(`$.recommendation: ${candidate.recommendation} -> findings (packet reports ${candidate.findings.length} finding(s))`);
    candidate.recommendation = 'findings';
  }
  return changes;
}

// Applied only when the last attempt of a job is still rejected: changes that
// lose the structured code fix but keep the packet. A
// code_change whose replacement is prose is a described change: kept as
// not_code, the text in fix.reason. Returns the list of changes made.
function salvageCandidate(candidate) {
  const changes = [];
  ((candidate && candidate.findings) || []).forEach((f, i) => {
    if (!f || !f.fix || f.fix.kind !== 'code_change' || typeof f.fix.tobe !== 'string' || !f.fix.tobe.trim() || looksLikeCode(f.fix.tobe)) return;
    changes.push(`$.findings[${i}].fix: code_change -> not_code (tobe is prose; kept in reason)`);
    f.fix.reason = [String(f.fix.reason || '').trim(), `Proposed change: ${f.fix.tobe.trim()}`].filter(Boolean).join('\n');
    f.fix.kind = 'not_code';
    f.fix.tobe = '';
  });
  return changes;
}

// Last-attempt salvage for the dominant repair failure: an evidence quote the
// runtime could not verify in a coverage row or a verdict. The row is
// downgraded honestly (unverified / cannot_determine, with the reason in the
// note) so the packet's findings survive and the loss is reported as a gap;
// finding evidence, authority and fixes stay strictly checked.
function salvagePacket(candidate, sources) {
  const changes = [];
  if (!candidate || typeof candidate !== 'object') return changes;
  const unverifiable = (ev) => !ev || typeof ev !== 'object' || validateEvidence(ev, sources, '').length > 0;
  const dropBad = (list, at) => {
    if (!Array.isArray(list)) return list;
    const keep = list.filter((ev, j) => {
      const ok = !unverifiable(ev);
      if (!ok) changes.push(`${at}[${j}]: dropped evidence the validator could not verify`);
      return ok;
    });
    return keep;
  };
  const addNote = (row, why) => {
    const text = String(row.note || '').trim();
    if (text.includes('runtime: the cited evidence could not be verified')) return;
    row.note = [text, `runtime: the cited evidence could not be verified; ${why}`].filter(Boolean).join(' ');
  };
  (candidate.coverage || []).forEach((row, i) => {
    if (!row || !Array.isArray(row.evidence)) return;
    const before = row.evidence.length;
    row.evidence = dropBad(row.evidence, `$.coverage[${i}].evidence`);
    if (row.evidence.length === before) return;
    if (row.disposition === 'reviewed' && !row.evidence.length) {
      row.disposition = 'unverified';
      changes.push(`$.coverage[${i}].disposition: reviewed -> unverified`);
    }
    addNote(row, row.disposition === 'unverified' ? 'the file is reported as not reviewed' : 'the row keeps its disposition');
  });
  const salvageVerdict = (v, at) => {
    if (!v || !Array.isArray(v.evidence)) return;
    const before = v.evidence.length;
    v.evidence = dropBad(v.evidence, `${at}.evidence`);
    if (v.evidence.length === before) return;
    // A numbered draft can lose a single citation after a proposed path
    // correction is declined. Other quotes need not cover that same claim.
    if (v.verdict === 'pass' && (sources.context?.execution?.numbered_patch ||
        !v.evidence.some((ev) => ev.kind === 'code'))) {
      v.verdict = 'cannot_determine';
      changes.push(`${at}.verdict: pass -> cannot_determine`);
    }
    addNote(v, v.verdict === 'cannot_determine' ? 'the verdict is reported as cannot_determine' : 'the verdict keeps its value');
  };
  (candidate.item_verdicts || []).forEach((v, i) => salvageVerdict(v, `$.item_verdicts[${i}]`));
  (candidate.viewpoint_verdicts || []).forEach((v, i) => salvageVerdict(v, `$.viewpoint_verdicts[${i}]`));
  return changes;
}

// Item id -> kind, from the frozen "review-items" input.
function itemKinds(sources) {
  const lines = sources && sources.input ? sources.input('review-items') : null;
  if (!lines) return new Map();
  try {
    return new Map(JSON.parse(lines.join('\n')).map((i) => [i.id, i.kind]));
  } catch {
    return new Map();
  }
}

function validateEvidence(ev, sources, at) {
  const errors = [];
  if(ev.kind==='input' && ['reviewer-excerpts','system-knowledge','knowledge-bank','rejection-hints'].includes(ev.path)) return [at+': orientation is not citable'];
  if (ev.source_ref_id !== undefined && (!ev.repo || ev.kind !== 'code')) return [at + '.source_ref_id requires related code'];
  if (ev.repo && sources.context?.source?.related) {
    const r = sources.context.source.related.find(x=>x.name===ev.repo);
    if (r && !require('./related').evidenceSha(r,ev.source_ref_id)) return [at + '.source_ref_id: select one frozen SHA for ' + ev.repo];
  }
  // Canonicalization resolves anchors where they are allowed; one still here
  // is unknown, or sits where the quote is the claim.
  if (ev.anchor !== undefined) {
    const r = sources.anchors ? resolveAnchor(ev.anchor, sources.anchors(), (file, rev) => sources.code(file, rev)) : { error: 'no diff anchors in this context' };
    return [`${at}.anchor: ${r.error || 'only coverage and verdict evidence may cite a hunk; quote the code verbatim'}`];
  }
  if (ev.kind === 'code') {
    if (path.isAbsolute(ev.path) || ev.path.split('/').includes('..')) {
      return [`${at}.path: must be repository-relative, got "${ev.path}"`];
    }
    if (ev.repo) {
      const names = sources.relatedNames ? sources.relatedNames() : [];
      if (!names.includes(ev.repo)) return [`${at}.repo: ${ev.repo} is not a related repository of this context (${names.join(', ') || 'none'})`];
      if (ev.revision !== undefined) return [`${at}.revision: a related repository is read at one frozen revision; omit "revision"`];
    }
  } else if (ev.repo !== undefined) {
    errors.push(`${at}.repo: only code evidence names a repository`);
  }
  if (ev.kind !== 'code' && ev.revision !== undefined) {
    errors.push(`${at}.revision: only code evidence has a revision`);
  }
  if (ev.kind === 'input' && !sources.inputIds().includes(ev.path)) {
    return [`${at}.path: "${ev.path}" is not a frozen input id (one of: ${sources.inputIds().join(', ')})`];
  }
  if (ev.kind === 'artifact') {
    const actual = sources.artifactSha(ev.path);
    if (!actual) return [`${at}.path: artifact "${ev.path}" does not exist in this revision`];
    if (ev.sha256 !== actual) errors.push(`${at}.sha256: must be ${actual} for artifact "${ev.path}"`);
  }
  const lines = linesFor(ev, sources);
  if (!lines) {
    const where = ev.kind === 'code' ? (ev.repo ? ` in ${ev.repo} at its frozen revision` : ` at ${ev.revision === 'base' ? 'base' : 'head'}`) : '';
    return [...errors, `${at}.path: "${ev.path}" does not exist${where}`];
  }
  const match = quoteMatchesAt(lines, ev.start_line, ev.end_line, ev.quote);
  if (!match.ok) errors.push(`${at}: ${match.error} of ${ev.kind} "${ev.path}" — re-read the lines and copy the quote verbatim, or fix the range`);
  else if (String(match.how || '').includes('end_slack')) {
    // The text exists, but only because the end line was stretched. If it
    // occurs more than once inside that stretched window, the citation does
    // not name one place: reject and repair rather than silently pick one.
    const { hits, height } = locateSlack(lines, ev, match.how);
    if (height - 1 > MAX_RANGE) errors.push(`${at}: quote exceeds ${MAX_RANGE} lines; cite a narrower range`);
    if (hits.length > 1) errors.push(`${at}: quote is ambiguous in ${ev.kind} "${ev.path}" (it occurs more than once); cite lines that identify one occurrence`);
  }
  return errors;
}

function regionText(ev, sources) {
  const lines = linesFor(ev, sources);
  if (!lines) return '';
  return lines.slice(ev.start_line - 1, Math.min(ev.end_line + END_SLACK, lines.length)).join('\n');
}

const PROSE_START = /^(add|only|ensure|use|change|replace|consider|should|make|we|the|this|it)\b/i;
function looksLikeCode(s) {
  const t = String(s).trim();
  if (!t || PROSE_START.test(t)) return false;
  return /[;{}()=<>[\]:]/.test(t) || /^\s*(def|return|if|for|while|class|import|from|@|raise|throw)\b/m.test(t);
}

function sortRefs(refs) {
  return [...refs].sort((a, b) => `${a.unit_id}/${a.role}`.localeCompare(`${b.unit_id}/${b.role}`));
}

// env: { sources, unit, role, items, requirements, expectedDependencyRefs }
function validatePacket(packet, env) {
  const errors = validateAgainst('review', packet, 'packet');
  if (errors.length) return errors;
  const { sources, unit, role } = env;
  const digest = sources.context.context_digest;
  if (packet.context_digest !== digest) errors.push(`$.context_digest: must be ${digest}`);
  if (unit.chunks && role==='technical' && sources.checkpoints)
    errors.push(...require('./reviewer-checkpoints').omissions(sources.checkpoints(unit),packet));
  if (packet.unit_id !== unit.id) errors.push(`$.unit_id: must be "${unit.id}"`);
  if (packet.role !== role) errors.push(`$.role: must be "${role}"`);

  const expectedRefs = sortRefs(env.expectedDependencyRefs || []);
  if (JSON.stringify(sortRefs(packet.dependency_refs)) !== JSON.stringify(expectedRefs)) {
    errors.push(
      expectedRefs.length
        ? `$.dependency_refs: copy the supplied packet_refs exactly: ${JSON.stringify(expectedRefs)}`
        : '$.dependency_refs: must be [] for a first-pass packet',
    );
  }

  // Coverage: every covered file/viewpoint exactly once, reviewed rows backed
  // by evidence. Review items are accounted for by item_verdicts instead.
  const coverIds = coverageIds(unit);
  const seen = new Map();
  packet.coverage.forEach((row, i) => {
    const at = `$.coverage[${i}]`;
    seen.set(row.id, (seen.get(row.id) || 0) + 1);
    if (!coverIds.includes(row.id)) errors.push(`${at}.id: "${row.id}" is not a coverage id of this unit (${coverIds.join(', ')})`);
    if (row.disposition === 'reviewed') {
      if (!row.evidence.length) errors.push(`${at}: disposition "reviewed" needs evidence; use "unverified" with a note if you could not check it`);
      const pair=unit.context_pairs?.find(p=>p.id===row.id);
      if (pair && !pair.sides.every(s=>require('./context-seams').supports(s,row.evidence)))
        errors.push(at+': interaction needs code evidence in both assigned sides and hunks');
      if (row.id.startsWith('file:') && !row.evidence.some((ev) => ev.kind === 'code' && ev.path === row.id.slice(5))) {
        errors.push(`${at}: a reviewed "${row.id}" row needs at least one code evidence with path "${row.id.slice(5)}"`);
      }
    }
    if (row.disposition==='reviewed' && unit.special_files?.some(f=>'file:'+f.path===row.id) &&
        !require('./reviewer-scope').proven(unit,row)) errors.push(at+': special file needs matching base/head or dependency pair and note');
    row.evidence.forEach((ev, j) => errors.push(...validateEvidence(ev, sources, `${at}.evidence[${j}]`)));
  });
  for (const id of coverIds) {
    const n = seen.get(id) || 0;
    if (n === 0) errors.push(`$.coverage: missing a row for "${id}"`);
    if (n > 1) errors.push(`$.coverage: "${id}" appears ${n} times; exactly once is required`);
  }

  // Review item verdicts. Gap and contradiction items have no expected
  // result, so they can only be described, never passed or failed.
  const itemById = new Map((env.items || []).map((i) => [i.id, i]));
  const coveredItems = unit.covers.filter((c) => /^I[1-9][0-9]*$/.test(c));
  const verdictItems = new Map();
  packet.item_verdicts.forEach((v, i) => {
    const at = `$.item_verdicts[${i}]`;
    verdictItems.set(v.item, (verdictItems.get(v.item) || 0) + 1);
    if (!coveredItems.includes(v.item)) errors.push(`${at}.item: ${v.item} is not covered by unit ${unit.id}`);
    const item = itemById.get(v.item);
    if (item && ['gap', 'contradiction'].includes(item.kind) && ['pass', 'fail'].includes(v.verdict)) {
      errors.push(`${at}: ${v.item} is a ${item.kind} item with no expected result; use "cannot_determine" (describe what the code does in note, with code evidence) or "not_applicable"`);
    }
    if (v.verdict === 'pass' && !v.evidence.some((ev) => ev.kind === 'code')) errors.push(`${at}: "pass" needs code evidence; without it use "cannot_determine"`);
    if (v.verdict === 'fail' && !packet.findings.some((f) => f.items.includes(v.item) || (f.authority.kind === 'requirement' && f.authority.id === v.item))) {
      errors.push(`${at}: "fail" for ${v.item} needs a finding that lists "${v.item}" in its items`);
    }
    // What the code did for the same situation at base: shown in base code,
    // unless the behaviour is new in this change.
    if (v.before && v.before.status !== 'new' && !v.evidence.some((ev) => ev.kind === 'code' && ev.revision === 'base')) {
      errors.push(`${at}.before: "${v.before.status}" needs a code quote at base in evidence (an entry with "revision": "base", quoted verbatim from the base commit); if the behaviour did not exist at base, use "new"`);
    }
    v.evidence.forEach((ev, j) => errors.push(...validateEvidence(ev, sources, `${at}.evidence[${j}]`)));
  });
  for (const [id, n] of verdictItems) if (n > 1) errors.push(`$.item_verdicts: ${id} appears ${n} times`);
  if (role === 'business') {
    for (const id of coveredItems) if (!verdictItems.has(id)) errors.push(`$.item_verdicts: missing a verdict for ${id}`);
  }

  // Viewpoint matrix: the runtime assigned the unit's checklist viewpoints;
  // the answering role gives exactly one verdict for each, the other none.
  errors.push(...require('./hypotheses').validate(packet,unit,role,(ev,at)=>validateEvidence(ev,sources,at),sources));
  const checks = unit.checks || [];
  const answering = checks.length && unit.roles ? checkRole(unit) : role;
  const vpVerdicts = packet.viewpoint_verdicts || [];
  if (role !== answering && vpVerdicts.length) {
    errors.push(`$.viewpoint_verdicts: must be []; the ${answering} reviewer of ${unit.id} answers them`);
  } else {
    const seenVp = new Map();
    vpVerdicts.forEach((v, i) => {
      const at = `$.viewpoint_verdicts[${i}]`;
      seenVp.set(v.viewpoint, (seenVp.get(v.viewpoint) || 0) + 1);
      if (!checks.includes(v.viewpoint)) errors.push(`${at}.viewpoint: ${v.viewpoint} is not a viewpoint assigned to unit ${unit.id} (${checks.join(', ') || 'none'})`);
      const under = packet.findings.filter((f) => f.authority.kind === 'curated_viewpoint' && f.authority.id === v.viewpoint);
      if (v.verdict === 'pass' && !v.evidence.some((ev) => ev.kind === 'code')) errors.push(`${at}: "pass" needs code evidence; without it use "cannot_determine"`);
      // The changed lines that raised the viewpoint: an answer that clears
      // it quotes each, and a "pass" that needs a guarantee shows it too.
      const sites = (unit.check_sites || {})[v.viewpoint] || [];
      if (sites.length && (v.verdict === 'pass' || v.verdict === 'not_applicable')) {
        const atHead = v.evidence.filter((ev) => ev.kind === 'code' && !ev.repo && ev.revision !== 'base');
        const covers = (ev, s) => {
          if (ev.path !== s.path || ev.start_line > s.line || s.line > ev.end_line) return false;
          if (v.viewpoint !== 'CK-TX-2') return true;
          // A wide range containing the write and a quote of the class
          // header alone must not clear the write. Require the site itself.
          const source = sources.code(s.path)?.[s.line - 1]?.trim();
          return Boolean(source && ev.quote.split(/\r?\n/)[s.line - ev.start_line]?.trim() === source);
        };
        const missing = sites.filter((s) => !atHead.some((ev) => covers(ev, s)));
        const anchors = sources && sources.anchors ? sources.anchors() : [];
        if (missing.length) errors.push(`${at}: "${v.verdict}" for ${v.viewpoint} must quote each changed line it was asked about; not quoted: ${missing.map((s) => siteRef(anchors, s)).join(', ')}. Cite each with exactly that anchor (a bare hunk id such as H3 quotes only its first changed line), or answer "fail" or "cannot_determine"`);
        const guarantee = guaranteeOf(v.viewpoint);
        if (v.verdict === 'pass' && guarantee && !v.evidence.some((ev) => ev.kind === 'code' && !sites.some((s) => covers(ev, s)))) {
          errors.push(`${at}: "pass" for ${v.viewpoint} also needs the code that guarantees it (${guarantee}), quoted apart from the lines it was asked about; if you cannot find it, answer "fail" or "cannot_determine"`);
        }
      }
      const dualBacked = !under.length && v.verdict === 'fail' && packet.findings.some((f) => f.authority && f.authority.kind === 'requirement' && findingOverlapsViewpoint(f, v, unit));
      if (v.verdict === 'fail' && !under.length && !dualBacked) errors.push(`${at}: "fail" for ${v.viewpoint} needs a finding whose authority is curated_viewpoint ${v.viewpoint}`);
      if (v.verdict !== 'fail' && under.length) errors.push(`${at}: ${under.map((f) => f.id).join(', ')} violates ${v.viewpoint}, but its verdict is "${v.verdict}"; use "fail"`);
      v.evidence.forEach((ev, j) => errors.push(...validateEvidence(ev, sources, `${at}.evidence[${j}]`)));
    });
    for (const [id, n] of seenVp) if (n > 1) errors.push(`$.viewpoint_verdicts: ${id} appears ${n} times`);
    if (role === answering) for (const id of checks) if (!seenVp.has(id)) errors.push(`$.viewpoint_verdicts: missing a verdict for ${id}`);
  }

  // Impact: the runtime assigned the callers of the unit's changed
  // declarations; each is answered once, from code read at the caller.
  const callers = unit.impacts || [];
  const impactRole = callers.length && unit.roles ? checkRole(unit) : role;
  const impVerdicts = packet.impact_verdicts || [];
  if(require('./reviewer-study').usesRecords(unit.study) && callers.length) {
    for(const issue of require('./reviewer-semantics').audit(unit,packet,sources))
      for(const reason of issue.errors) errors.push('$.impact_verdicts['+issue.index+']: '+issue.caller+' '+reason);
  }
  if (role !== impactRole && impVerdicts.length) {
    errors.push(`$.impact_verdicts: must be []; the ${impactRole} reviewer of ${unit.id} answers them`);
  } else {
    const seenImp = new Map();
    // The caller's own file: in this repository, or in the related one it lives in.
    const inCaller = (evs, c) => evs.some((ev) => ev.kind === 'code' && ev.path === c.from.path && (ev.repo || null) === (c.repo || null));
    const callerAt = (c) => `${c.repo ? `${c.repo}:` : ''}${c.from.path}`;
    impVerdicts.forEach((v, i) => {
      const at = `$.impact_verdicts[${i}]`;
      seenImp.set(v.caller, (seenImp.get(v.caller) || 0) + 1);
      const c = callers.find((x) => x.id === v.caller);
      if(c?.boundary && v.verdict!=='cannot_determine' && !require('./reviewer-boundaries').both(c,v.evidence,sources))
        errors.push(at+': '+v.caller+' needs evidence at the exact caller and target declaration, or cannot_determine');
      if (!c) {
        errors.push(`${at}.caller: ${v.caller} is not a caller assigned to unit ${unit.id} (${callers.map((x) => x.id).join(', ') || 'none'})`);
      } else if (c.mismatch && ['compatible', 'not_affected'].includes(v.verdict)) {
        errors.push(`${at}: ${v.caller} ${c.mismatch}: it cannot be "${v.verdict}"; open the call and report it as "broken" with a finding, or "cannot_determine" if an overload elsewhere accepts it`);
      } else if (['compatible', 'not_affected'].includes(v.verdict) && !inCaller(v.evidence, c)) {
        errors.push(`${at}: "${v.verdict}" needs code evidence in the caller ${callerAt(c)} (around line ${c.from.line}${c.repo ? `; quote it with "repo": "${c.repo}"` : ''}); without it use "cannot_determine"`);
      } else if (v.verdict === 'broken' && !packet.findings.some((f) => inCaller(f.evidence, c))) {
        errors.push(`${at}: "broken" for ${v.caller} needs a finding with code evidence in the caller ${callerAt(c)}`);
      }
      v.evidence.forEach((ev, j) => errors.push(...validateEvidence(ev, sources, `${at}.evidence[${j}]`)));
    });
    for (const [id, n] of seenImp) if (n > 1) errors.push(`$.impact_verdicts: ${id} appears ${n} times`);
    if (role === impactRole) for (const c of callers) if (!seenImp.has(c.id)) errors.push(`$.impact_verdicts: missing a verdict for ${c.id} (${c.from.symbol} at ${c.from.path}:${c.from.line})`);
  }

  // Static leads triage: every assigned added-line static/secret/CI lead is
  // explicitly triaged (confirmed_defect, triaged_out with code evidence, or
  // cannot_determine) so nothing is silently dropped.
  const leads = unit.leads || [];
  const leadRole = leads.length && unit.roles ? checkRole(unit) : role;
  const leadVerdicts = packet.lead_verdicts || [];
  if (role !== leadRole && leadVerdicts.length) {
    errors.push(`$.lead_verdicts: must be []; the ${leadRole} reviewer of ${unit.id} answers them`);
  } else {
    const seenLead = new Map();
    leadVerdicts.forEach((v, i) => {
      const at = `$.lead_verdicts[${i}]`;
      seenLead.set(v.lead, (seenLead.get(v.lead) || 0) + 1);
      const l = leads.find((x) => x.id === v.lead);
      if (!l) {
        errors.push(`${at}.lead: ${v.lead} is not a lead assigned to unit ${unit.id} (${leads.map((x) => x.id).join(', ') || 'none'})`);
      } else if (v.verdict === 'triaged_out' && !v.evidence.some((ev) => ev.kind === 'code')) {
        errors.push(`${at}: "triaged_out" for ${v.lead} needs code evidence showing why the lead is unreachable, guarded, or a false positive`);
      } else if (v.verdict === 'confirmed_defect' && !packet.findings.some((f) => (f.evidence || []).some((ev) => ev.kind === 'code' && ev.path === l.path))) {
        errors.push(`${at}: "confirmed_defect" for ${v.lead} needs a finding in findings[] with code evidence in ${l.path}`);
      }
      v.evidence.forEach((ev, j) => errors.push(...validateEvidence(ev, sources, `${at}.evidence[${j}]`)));
    });
    for (const [id, n] of seenLead) if (n > 1) errors.push(`$.lead_verdicts: ${id} appears ${n} times`);
    if (role === leadRole) for (const l of leads) if (!seenLead.has(l.id)) errors.push(`$.lead_verdicts: missing a verdict for ${l.id} (${l.tool} at ${l.path}:${l.line})`);
  }

  errors.push(...findingErrors(packet.findings,env,itemById));
  if (packet.findings.length && packet.recommendation !== 'findings') errors.push('$.recommendation: must be "findings" when findings are reported');
  if (!packet.findings.length && packet.recommendation === 'findings') errors.push('$.recommendation: "findings" with an empty findings list');
  return errors;
}

// Records arrive before coverage exists. Validate the actual shape being submitted.
function validateFinding(finding,env) {
  const errors=validateAgainst('review',finding,'finding');
  if(errors.length) return errors;
  return findingErrors([finding],env,new Map((env.items||[]).map(item=>[item.id,item])));
}

function findingErrors(findings,env,itemById) {
  const {unit,role,sources}=env;
  const errors=[];
  // Requirement authority: a review item (I*) or a requirement item (AC*).
  const reqIds = new Set([...itemById.keys(), ...((env.requirements && env.requirements.items) || []).map((i) => i.id)]);
  const idPattern = new RegExp(`^${unit.id}-${role}-F[1-9][0-9]*$`);
  const ids = new Set();
  findings.forEach((f, i) => {
    const at = `$.findings[${i}]`;
    if (!idPattern.test(f.id)) errors.push(`${at}.id: must look like "${unit.id}-${role}-F${i + 1}"`);
    if (ids.has(f.id)) errors.push(`${at}.id: duplicate id ${f.id}`);
    ids.add(f.id);
    const blocking = f.severity === 'P1' || f.severity === 'P2';
    if (blocking && f.confidence === 'HYPOTHESIS') errors.push(`${at}: a HYPOTHESIS cannot be ${f.severity}; downgrade to P3/P4 or support it as LIKELY`);
    for (const id of f.items) if (!itemById.has(id)) errors.push(`${at}.items: ${id} is not a review item`);
    errors.push(...require('./evidence-graph').validate(f,unit,sources).map(e=>at+'.evidence_links: '+e));
    if (!f.evidence.some((ev) => ev.kind === 'code')) errors.push(`${at}.evidence: needs at least one code evidence`);
    f.evidence.forEach((ev, j) => errors.push(...validateEvidence(ev, sources, `${at}.evidence[${j}]`)));

    const a = f.authority;
    errors.push(...validateEvidence(a.source, sources, `${at}.authority.source`));
    if (a.kind === 'requirement') {
      if (!reqIds.has(a.id)) errors.push(`${at}.authority.id: "${a.id}" is not a frozen review item (I*) or requirement item (AC*)`);
      if (a.source.kind !== 'input' || !['review-items', 'requirements', 'spec'].includes(a.source.path)) errors.push(`${at}.authority.source: cite the frozen input "review-items" (or "requirements" / "spec")`);
    } else if (a.kind === 'curated_viewpoint') {
      if (!sources.policyText().includes(a.id)) errors.push(`${at}.authority.id: "${a.id}" does not occur in any frozen policy/checklist input`);
    } else if (a.kind === 'inferred' && f.severity === 'P1') {
      // A LIKELY defect shown in code may block on engineering judgement
      // (P2): a call that no longer compiles has no checklist line of its
      // own. P1 (data loss, money, security, outage) still needs authority.
      errors.push(`${at}: inferred authority cannot support P1; cite a requirement or checklist viewpoint, or downgrade to P2`);
    }

    if (f.fix.kind === 'code_change') {
      if (!f.fix.asis.trim()) errors.push(`${at}.fix.asis: copy the exact current source lines`);
      else {
        const asis = collapse(f.fix.asis);
        const inEvidence = f.evidence.some((ev) => ev.kind === 'code' && collapse(regionText(ev, sources)).includes(asis));
        if (!inEvidence) errors.push(`${at}.fix.asis: must be copied verbatim from one of this finding's code evidence ranges`);
      }
      if (!looksLikeCode(f.fix.tobe)) errors.push(`${at}.fix.tobe: must be replacement code, not prose; explanations belong in fix.reason`);
      if (collapse(f.fix.tobe) === collapse(f.fix.asis)) errors.push(`${at}.fix.tobe: identical to fix.asis`);
    }
    if (f.verification.method === 'executed' && !f.verification.evidence.some((ev) => ev.kind === 'artifact')) {
      errors.push(`${at}.verification: "executed" needs a hash-bound artifact log; review workers are read-only, so use "inspected"`);
    }
    f.verification.evidence.forEach((ev, j) => errors.push(...validateEvidence(ev, sources, `${at}.verification.evidence[${j}]`)));
  });
  return errors;
}

const GATE_KEYS = ['reachable', 'pr_introduced', 'in_repo_contract', 'concrete_harm'];
const GATE_VALS = new Set(['yes', 'no', 'unknown']);

// Parse "[GATES reachable=... pr_introduced=... in_repo_contract=... concrete_harm=...]"
// from defense_attempted. Returns null when absent (legacy rebuttals), { incomplete: true, gates }
// when malformed, or the normalized 4-key object when valid.
function parseRebuttalGates(defenseAttempted) {
  const m = /^\s*\[GATES\s+([^\]]+)\]/i.exec(String(defenseAttempted || ''));
  if (!m) return null;
  const gates = {};
  for (const part of m[1].trim().split(/\s+/)) {
    const kv = /^([a-z_]+)=([a-z_]+)$/i.exec(part);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].toLowerCase();
    if (GATE_KEYS.includes(key)) gates[key] = val;
  }
  if (!GATE_KEYS.every((k) => GATE_VALS.has(gates[k]))) return { incomplete: true, gates };
  return gates;
}

// Blind red-team defense of exactly one finding.
function validateRebuttal(rebuttal, env) {
  const errors = validateAgainst('review', rebuttal, 'rebuttal');
  if (errors.length) return errors;
  const { sources, finding } = env;
  if (rebuttal.context_digest !== sources.context.context_digest) errors.push(`$.context_digest: must be ${sources.context.context_digest}`);
  if (rebuttal.finding_id !== finding.id) errors.push(`$.finding_id: must be "${finding.id}"`);
  const expected = sha256Value(finding);
  if (rebuttal.finding_sha256 !== expected) errors.push(`$.finding_sha256: must be ${expected}`);
  const gates = parseRebuttalGates(rebuttal.defense_attempted);
  if (gates) {
    if (gates.incomplete) {
      errors.push('$.defense_attempted: [GATES ...] header must define all four keys reachable, pr_introduced, in_repo_contract, concrete_harm as yes|no|unknown');
    } else {
      const vals = GATE_KEYS.map((k) => gates[k]);
      const expectedVerdict = vals.includes('no') ? 'FINDING_WITHDRAWN' : vals.includes('unknown') ? 'UNRESOLVED' : 'FINDING_STANDS';
      if (rebuttal.verdict !== expectedVerdict) {
        errors.push(`$.verdict: GATES (${GATE_KEYS.map((k) => `${k}=${gates[k]}`).join(' ')}) require verdict "${expectedVerdict}", got "${rebuttal.verdict}"`);
      }
    }
  }
  const validCodeEvs = new Set();
  rebuttal.evidence.forEach((ev, i) => {
    const evErrors = validateEvidence(ev, sources, `$.evidence[${i}]`);
    errors.push(...evErrors);
    if (!evErrors.length && ev && ev.kind === 'code') validCodeEvs.add(ev);
  });
  const codeEvs = rebuttal.evidence.filter((ev) => ev.kind === 'code');
  if (!codeEvs.length) errors.push('$.evidence: needs at least one code evidence you found yourself');
  // Anti-sycophancy gate: FINDING_STANDS must quote independent context outside
  // the finding's own cited lines (caller, callee, guard, config, or enclosing
  // method), unless the finding's file is tiny (<=15 lines) or opted out.
  // Symmetrically, FINDING_WITHDRAWN must cite concrete counter-evidence (guard,
  // validation, caller/callee, or enclosing check) with a substantive reason.
  if (process.env.ARW_REDTEAM_STRICT !== 'off' && codeEvs.length) {
    const fRanges = (finding.evidence || []).filter((ev) => ev && ev.kind === 'code' && !ev.repo && ev.revision !== 'base');
    const tinyOnly = fRanges.length > 0 && fRanges.every((fr) => {
      const lines = sources.code(fr.path, 'reviewed');
      return !lines || lines.length <= 15;
    });
    const effectiveEnd = (ev) => {
      const lines = sources.code(ev.path, 'reviewed');
      if (!lines || !Number.isInteger(ev.start_line) || !Number.isInteger(ev.end_line) || ev.start_line < 1) return null;
      const q = String(ev.quote || '').replace(/\r\n/g, '\n');
      const last = Math.min(ev.end_line, lines.length);
      if (last >= ev.start_line && regionMatches(lines.slice(ev.start_line - 1, last).join('\n'), q)) {
        return ev.end_line;
      }
      for (let e = last + 1; e <= Math.min(last + END_SLACK, lines.length); e += 1) {
        if (regionMatches(lines.slice(ev.start_line - 1, e).join('\n'), q)) return e;
      }
      return null;
    };
    const fSpans = fRanges.map((fr) => ({
      path: fr.path,
      start_line: fr.start_line,
      end_line: effectiveEnd(fr) ?? fr.end_line,
    }));
    const isIndependentEvidence = (ev) => {
      if (!validCodeEvs.has(ev)) return false;
      if (ev.repo || ev.revision === 'base') return true;
      const effEnd = effectiveEnd(ev);
      if (effEnd == null) return false;
      return !fSpans.some((fr) => ev.path === fr.path && ev.start_line <= fr.end_line && fr.start_line <= effEnd);
    };
    if (rebuttal.verdict === 'FINDING_STANDS' && fSpans.length && !tinyOnly) {
      const hasIndependent = codeEvs.some((ev) => isIndependentEvidence(ev));
      if (!hasIndependent) {
        const excluded = fSpans.map((fr) => `${fr.path}:${fr.start_line}-${fr.end_line}`).join(', ');
        errors.push(
          `$.evidence: FINDING_STANDS cannot rely solely on re-quoting the finding's own lines (excluded range(s): ${excluded}); inspect and quote non-overlapping code outside those lines (a caller, callee, guard, config, or enclosing method), or answer UNRESOLVED if you cannot verify reachability`,
        );
      }
    }
    if (rebuttal.verdict === 'FINDING_WITHDRAWN' && fSpans.length && !tinyOnly) {
      const reasonText = String(rebuttal.reason || '').replace(/\s+/g, '');
      const hasGuardSyntax = codeEvs.some((ev) => validCodeEvs.has(ev) && /\b(if|assert|require|check|validate|try|catch|null|None|Optional|instanceof|isinstance|return|throw|raise)\b|@(?:NotNull|NonNull|PreAuthorize|Secured|RolesAllowed|Valid|Entity|Column|Table|ControllerAdvice|RestControllerAdvice|ExceptionHandler|Transactional)\b/.test(ev.quote || ''));
      const hasIndependent = codeEvs.some((ev) => isIndependentEvidence(ev));
      if (reasonText.length < 20 || (!hasIndependent && !hasGuardSyntax)) {
        errors.push(
          '$.evidence: FINDING_WITHDRAWN requires substantive counter-evidence (a concrete explanation >= 20 chars and code evidence quoting the guard, sibling controller, entity/schema, caller, or validation that prevents or disproves the defect)',
        );
      }
    }
  }
  return errors;
}

// Strip no-op self-aliases and duplicate alias keys that trigger wasted
// synthesis repair rounds without altering valid cluster aliases.
function canonicalizeSynthesis(candidate) {
  const changes = [];
  if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.aliases)) return changes;
  const seen = new Set();
  const kept = [];
  candidate.aliases.forEach((a, i) => {
    if (a && typeof a === 'object' && a.id && a.id === a.duplicate_of) {
      changes.push(`$.aliases[${i}]: dropped no-op self-alias ${a.id} -> ${a.duplicate_of}`);
      return;
    }
    if (a && typeof a === 'object' && a.id && seen.has(a.id)) {
      changes.push(`$.aliases[${i}]: dropped duplicate alias for ${a.id}`);
      return;
    }
    if (a && typeof a === 'object' && a.id) seen.add(a.id);
    kept.push(a);
  });
  if (kept.length !== candidate.aliases.length) candidate.aliases = kept;
  return changes;
}

// env: { sources, expectedPacketRefs, findingIds:Set, recommendation }
function validateSynthesis(synthesis, env) {
  const errors = validateAgainst('review', synthesis, 'synthesis');
  if (errors.length) return errors;
  const { sources } = env;
  if (synthesis.context_digest !== sources.context.context_digest) errors.push(`$.context_digest: must be ${sources.context.context_digest}`);
  if (JSON.stringify(sortRefs(synthesis.packet_refs)) !== JSON.stringify(sortRefs(env.expectedPacketRefs))) {
    errors.push('$.packet_refs: must equal the supplied packet_refs exactly');
  }
  const aliasOf = new Map();
  synthesis.aliases.forEach((a, i) => {
    if (!env.findingIds.has(a.id)) errors.push(`$.aliases[${i}].id: unknown finding ${a.id}`);
    if (!env.findingIds.has(a.duplicate_of)) errors.push(`$.aliases[${i}].duplicate_of: unknown finding ${a.duplicate_of}`);
    if (a.id === a.duplicate_of) errors.push(`$.aliases[${i}]: a finding cannot alias itself`);
    if (aliasOf.has(a.id)) errors.push(`$.aliases[${i}]: ${a.id} aliased twice`);
    aliasOf.set(a.id, a.duplicate_of);
  });
  if(env.qualityFindings){
    const metas=new Map(env.qualityFindings.map(f=>[f.id,f]));
    for(const [id,target] of aliasOf){
      const from=metas.get(id),to=metas.get(target);
      if(!from?.cluster_id||from.cluster_id!==to?.cluster_id||to.state==='withdrawn'||aliasOf.has(target))
        errors.push('Deep review requires a visible target in the same runtime cluster for '+id);
    }
  }
  for (const start of aliasOf.keys()) {
    const visited = new Set([start]);
    let cur = aliasOf.get(start);
    while (aliasOf.has(cur)) {
      if (visited.has(cur)) {
        errors.push(`$.aliases: cycle through ${start}`);
        break;
      }
      visited.add(cur);
      cur = aliasOf.get(cur);
    }
  }
  synthesis.overview.forEach((flow, i) => {
    flow.finding_ids.forEach((id) => {
      if (!env.findingIds.has(id)) errors.push(`$.overview[${i}].finding_ids: unknown finding ${id}`);
    });
    flow.evidence.forEach((ev, j) => errors.push(...validateEvidence(ev, sources, `$.overview[${i}].evidence[${j}]`)));
  });
  if (synthesis.recommendation !== env.recommendation) {
    errors.push(`$.recommendation: the runtime computed "${env.recommendation}" from packets and rebuttals; it must match`);
  }
  return errors;
}

// The plain review is prose: it only has to say something and end with the
// verdict line its prompt asks for. Its claims are checked once converted.
const PLAIN_MAX = 200000;
function validatePlain(candidate) {
  const text = candidate && typeof candidate.text === 'string' ? candidate.text.trim() : '';
  if (!text) return ['the review is empty'];
  if (text.length > PLAIN_MAX) return [`the review is ${text.length} characters; keep it under ${PLAIN_MAX}`];
  const last = text.split('\n').filter((l) => l.trim()).pop();
  if (!/\b(approve|request changes)\b/i.test(last)) return ['the review must end with a one-line verdict: "approve" or "request changes"'];
  return [];
}

// Repository segments are addressed by their immutable plan IDs. The model
// cannot choose a checkout, revision, path, or line outside the supplied input.
function validateRepositoryPacket(packet, job, issues = []) {
  const errors = validateAgainst('repository', packet, job.claims ? 'assessment' : 'review');
  if (errors.length) {
    for (const e of errors) issues.push({at:e.match(/^\$[\w.[\]]*/)?.[0]||'$',code:'SCHEMA'});
    return errors;
  }
  const fail = (at,code,message,extra) => {
    issues.push({at,code,...extra});
    errors.push(message);
  };
  if (packet.unit !== job.unit) fail('unit','UNIT_ID','Return the assigned unit ID');
  const byId = new Map(job.ranges.map(part => [part.id, part]));
  const remaining = new Set((job.claims || job.ranges).map(item => item.id));
  const evidence = (ref, at, coverage = false) => {
    const part = byId.get(ref.id);
    if (coverage && part && ref.line === part.start && ref.quote === part.lines[0] && part.lines.every(s=>!s.trim())) return;
    const inside = Boolean(part && ref.line >= part.start && ref.line <= part.end);
    if (inside && ref.quote.trim() && part.lines[ref.line - part.start] === ref.quote) return;
    let code = 'EVIDENCE_RANGE';
    if (part) {
      const first = part.lines.indexOf(ref.quote);
      const text = ref.quote.trim();
      if (!text) code = 'EVIDENCE_EMPTY';
      else if (first >= 0) code = first === part.lines.lastIndexOf(ref.quote) ? 'LINE_UNIQUE' : 'LINE_AMBIGUOUS';
      else code = part.lines.some(s=>s.trim()===text) ? 'QUOTE_WHITESPACE' : 'QUOTE_TEXT';
    }
    fail(at,code,`${at}: cite a nonempty line in the assigned range verbatim, including whitespace`,
      part && ref.quote.trim() ? {in_range:inside} : {});
  };
  const rows = job.claims ? packet.assessments : packet.rows;
  const group = job.claims ? 'assessments' : 'rows';
  for (const [i, row] of rows.entries()) {
    const at = group+'['+i+']';
    if (!remaining.delete(row.id)) fail(at+'.id','UNEXPECTED_ID',`Entry ${i}: unknown or duplicate ID`);
    if (!(job.claims ? row.reason : row.note).trim()) fail(at,'EMPTY_REASON',`Entry ${i}: explain the decision`);
    if (row.verdict === 'cannot_determine') issues.push({at,code:'CONTEXT_GAP'});
    if (job.claims) {
      if (row.verdict !== 'cannot_determine' && !row.evidence.length) fail(at+'.evidence','MISSING_EVIDENCE',`Entry ${i}: a decision requires source evidence`);
      row.evidence.forEach((ref, j) => evidence(ref, `assessments[${i}].evidence[${j}]`));
    } else if (row.verdict !== 'cannot_determine' || row.line !== 0 || row.quote !== '') {
      evidence(row, `rows[${i}]`, true);
    }
  }
  if (remaining.size) fail(group,'MISSING_ID','Missing IDs: ' + [...remaining].join(', '),{ids:[...remaining]});
  for (const [i, finding] of (packet.findings || []).entries()) {
    for (const key of ['title','trigger','impact','fix']) {
      const at = `findings[${i}].${key}`;
      if (!finding[key].trim()) fail(at,'EMPTY_FIELD',at+': must be nonempty');
    }
    finding.evidence.forEach((ref, j) => evidence(ref, `findings[${i}].evidence[${j}]`));
  }
  return errors;
}

module.exports = {
  validateRepositoryPacket,
  validatePlain,
  splitLines,
  collapse,
  makeSources,
  quoteMatchesAt,
  locateQuote,
  canonicalizeCandidate,
  canonicalizeSynthesis,
  salvageCandidate,
  salvagePacket,
  validateEvidence,
  validatePacket,
  validateFinding,
  validateRebuttal,
  parseRebuttalGates,
  validateSynthesis,
  looksLikeCode,
  coverageIds,
  SUGGESTION,
  END_SLACK,
};
