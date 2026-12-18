'use strict';
// Turns the planner's B/T proposal into the enforced unit ledger. Orphans (O),
// seams (S) and the whole-diff viewpoints (V0, V1) are added by code, so the
// coverage rules never depend on the model remembering them.
const path = require('node:path');

const ORPHAN_CHUNK = 8;

function viewpointChunkSize(env = process.env) {
  const n = Number(env && env.ARW_VIEWPOINT_FILES);
  return Number.isInteger(n) && n > 0 ? n : 25;
}

// Files sorted by path, cut into near-equal parts of at most the chunk size,
// so each part holds neighbouring directories.
function viewpointChunks(files, env = process.env) {
  const size = viewpointChunkSize(env);
  if (files.length <= size) return [files];
  const sorted = [...files].sort();
  const parts = Math.ceil(sorted.length / size);
  const per = Math.ceil(sorted.length / parts);
  const out = [];
  for (let i = 0; i < sorted.length; i += per) out.push(sorted.slice(i, i + per));
  return out;
}

function dirSummary(files) {
  const dirs = [...new Set(files.map((f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.')))];
  return dirs.length <= 3 ? dirs.join(', ') : `${dirs.slice(0, 3).join(', ')} and ${dirs.length - 3} more director${dirs.length - 3 === 1 ? 'y' : 'ies'}`;
}

// The whole-diff pass is a free review: one senior reviewer reads the whole
// change and hunts for defects, without per-file rows or checklists. Measured
// on luna, it found behaviour bugs the planned units missed, where the two
// old checklist sweeps (V0 technical, V1 business) cost 19% of the tokens for
// one finding. Its findings go through the same validator and red team.
const VIEWPOINTS = [
  { id: 'V0', roles: ['technical'], hunt: true, desc: 'Free review of the whole change: read it as a senior engineer would before approving and hunt for defects the planned units can miss (behaviour across files, callers, state, money, security).' },
];

// Lenses for several free reviews (ARW_HUNT_LENSES): where a model's
// reasoning effort cannot be raised (a provider that fixes it), several
// reads from different angles stand in for one deeper read. Duplicate
// findings cluster into votes.
const LENSES = [
  { name: 'general', brief: 'Read it as a senior engineer would before approving.' },
  { name: 'business', brief: 'Read it as a QA analyst for the business rules: state transitions, money and rounding, limits, permissions and ownership, data consistency, what the user sees.' },
  { name: 'adversarial', brief: 'Read it as an attacker and a failure tester: malformed and boundary input, missing authorization, retries and duplicates, concurrency, partial failures, resources left open.' },
  { name: 'maintainer', brief: 'Read it as the maintainer of the code around it: callers of every changed declaration, contracts, configuration, migrations, what breaks for code the diff does not show.' },
];

function lensesFrom(env = process.env) {
  const v = String(env.ARW_HUNT_LENSES || '').trim().toLowerCase();
  if (!v) return [LENSES[0]];
  if (v === '0' || v === 'off') return [];
  if (/^\d+$/.test(v)) return LENSES.slice(0, Math.min(LENSES.length, Number(v)));
  const picked = v.split(',').map((s) => LENSES.find((l) => l.name === s.trim())).filter(Boolean);
  return picked.length ? picked : [LENSES[0]];
}

// The whole-diff free review units: one per lens (V0, V1, ...), each split
// into parts on a large PR (or 1 risk-focused top-N unit when P0 plain review
// covers the whole PR and ARW_HUNT_SCOPE !== 'all'); models from
// ARW_HUNT_MODELS are given in turn.
function huntUnits(reviewableFiles, env = process.env, { risks = null } = {}) {
  const chunkSize = viewpointChunkSize(env);
  const huntScope = String((env && env.ARW_HUNT_SCOPE) || 'top-risk').trim();
  const plainOn = String((env && env.ARW_PLAIN_REVIEW) || 'off').trim().toLowerCase() === 'on';
  const useTopRisk = plainOn && huntScope !== 'all' && reviewableFiles.length > chunkSize;
  let chunks;
  if (useTopRisk) {
    const score = (f) => (risks && typeof risks.get === 'function' ? Number(risks.get(f)) || 0 : 0);
    const topFiles = [...reviewableFiles]
      .sort((a, b) => score(b) - score(a) || a.localeCompare(b))
      .slice(0, chunkSize);
    chunks = [topFiles];
  } else {
    chunks = viewpointChunks(reviewableFiles, env);
  }
  const lenses = lensesFrom(env);
  const models = String(env.ARW_HUNT_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const v = VIEWPOINTS[0];
  const units = [];
  lenses.forEach((lens, li) => {
    const base = `V${li}`;
    chunks.forEach((files, i) => {
      const id = chunks.length === 1 ? base : `${base}_${i + 1}`;
      const baseDesc = `${v.desc}${lenses.length > 1 ? ` Lens: ${lens.name}.` : ''}`;
      const desc = useTopRisk
        ? `${baseDesc} Top ${files.length}/${reviewableFiles.length} riskiest files: ${dirSummary(files)}.`
        : chunks.length === 1
          ? baseDesc
          : `${baseDesc} Part ${i + 1}/${chunks.length}: ${dirSummary(files)}.`;
      units.push({
        id,
        kind: 'viewpoint',
        hunt: true,
        ...(useTopRisk ? { hunt_scope: 'top-risk' } : {}),
        lens: lens.name,
        ...(models.length ? { model: models[li % models.length] } : {}),
        desc,
        covers: [`viewpoint:${id}`, ...files.map((f) => `file:${f}`)],
        depends_on: [],
        required: true,
        roles: v.roles,
        status: 'NOT_RUN',
      });
    });
  });
  // The plain review: opt-in free prompt over the whole PR, never split, as a
  // senior engineer reads it; its prose is turned into findings afterwards.
  if (plainOn) {
    units.push({
      id: 'P0',
      kind: 'viewpoint',
      hunt: true,
      plain: true,
      lens: 'plain',
      ...(models.length ? { model: models[0] } : {}),
      desc: 'Plain review of the whole PR, as a senior engineer reads it before approving; its findings are then quoted and checked.',
      covers: ['viewpoint:P0', ...reviewableFiles.map((f) => `file:${f}`)],
      depends_on: [],
      required: true,
      roles: ['technical'],
      status: 'NOT_RUN',
    });
  }
  return units;
}

// A small PR gains nothing from planning: one unit reads all of it (with both
// reviewers when there are review items), plus the free review.
function smallPrLimits(env = process.env) {
  const n = (k, d) => (Number.isInteger(Number(env[k])) && Number(env[k]) >= 0 ? Number(env[k]) : d);
  return { files: n('ARW_SMALL_PR_FILES', 3), lines: n('ARW_SMALL_PR_LINES', 300) };
}

function isSmallPr(parsed, reviewableFiles, env = process.env) {
  const { files, lines } = smallPrLimits(env);
  if (env.ARW_SMALL_PR === 'off' || reviewableFiles.length > files) return false;
  const set = new Set(reviewableFiles);
  const changed = parsed.filter((p) => set.has(p.path)).reduce((s, p) => s + (p.added || 0) + (p.removed || 0), 0);
  return changed <= lines;
}

function smallPrUnits(reviewableFiles, items, { risks = null } = {}) {
  const hasItems = Boolean(items && items.length);
  const id = hasItems ? 'B1' : 'T1';
  const unit = {
    id,
    kind: hasItems ? 'business' : 'technical',
    desc: 'Small PR: the whole change in one unit.',
    covers: [...reviewableFiles.map((f) => `file:${f}`), ...(hasItems ? items.map((i) => i.id) : [])],
    depends_on: [],
    required: true,
    roles: hasItems ? ['business', 'technical'] : ['technical'],
    status: 'NOT_RUN',
  };
  const units = [unit, ...huntUnits(reviewableFiles, process.env, { risks })];
  const plan = { schema_version: '1.0', hypotheses: [], units: [{ id, kind: unit.kind, desc: unit.desc, files: reviewableFiles, items: hasItems ? items.map((i) => i.id) : [] }], gaps: [], notes: 'small PR (no planner)' };
  return { units, required_coverage: [...new Set(units.flatMap((u) => u.covers))].sort(), errors: [], plan };
}

// Returns { units, required_coverage, errors }. Errors are phrased for the
// planner's repair prompt.
// items: review items (spec-derived, or one per requirement item) or null.
function buildUnits(plan, reviewableFiles, items, { singleRole = false, risks = null } = {}) {
  const errors = [];
  const fileSet = new Set(reviewableFiles);
  const reviewItems = Array.isArray(items) ? items : [];
  const itemIds = new Set(reviewItems.map((i) => i.id));
  const units = [];
  const seen = new Set();

  for (const u of plan.units) {
    if (seen.has(u.id)) errors.push(`unit ${u.id} is defined twice`);
    seen.add(u.id);
    const expectedKind = u.id.startsWith('B') ? 'business' : 'technical';
    if (u.kind !== expectedKind) errors.push(`unit ${u.id}: id prefix ${u.id[0]} requires kind "${expectedKind}"`);
    if (u.kind === 'technical' && u.items.length) errors.push(`unit ${u.id}: only business (B*) units may cover review items`);
    for (const f of u.files) if (!fileSet.has(f)) errors.push(`unit ${u.id}: "${f}" is not a reviewable changed file`);
    for (const id of u.items) if (!itemIds.has(id)) errors.push(`unit ${u.id}: ${id} is not a review item id`);
    const hasUnitItems = Array.isArray(u.items) && u.items.length > 0;
    const roles = u.kind === 'business'
      ? (hasUnitItems ? (singleRole ? ['business'] : ['business', 'technical']) : ['technical'])
      : ['technical'];
    units.push({
      id: u.id,
      kind: u.kind,
      desc: u.desc,
      covers: [...new Set([...u.files.map((f) => `file:${f}`), ...u.items])],
      depends_on: [],
      required: true,
      roles,
      status: 'NOT_RUN',
    });
  }

  // Every review item is graded, gaps and contradictions included (the
  // reviewer reports what the code does where the spec is silent).
  for (const item of reviewItems) {
    if (!units.some((u) => u.kind === 'business' && u.covers.includes(item.id))) {
      errors.push(`${item.id} (${item.kind}) is not covered by any business (B*) unit`);
    }
  }

  // Orphans: changed files no proposed unit claims.
  const claimed = new Set(units.flatMap((u) => u.covers.filter((c) => c.startsWith('file:')).map((c) => c.slice(5))));
  const orphans = reviewableFiles.filter((f) => !claimed.has(f));
  for (let i = 0; i < orphans.length; i += ORPHAN_CHUNK) {
    const chunk = orphans.slice(i, i + ORPHAN_CHUNK);
    units.push({
      id: `O${i / ORPHAN_CHUNK + 1}`,
      kind: 'orphan',
      desc: `Files no planned unit claimed: ${chunk.join(', ')}`,
      covers: chunk.map((f) => `file:${f}`),
      depends_on: [],
      required: true,
      roles: ['technical'],
      status: 'NOT_RUN',
    });
  }

  // Seams: files claimed by 2+ substantive units, grouped by the set of units.
  const owners = new Map();
  for (const u of units) {
    for (const c of u.covers) {
      if (!c.startsWith('file:')) continue;
      if (!owners.has(c)) owners.set(c, []);
      owners.get(c).push(u.id);
    }
  }
  const seamGroups = new Map();
  for (const [cover, ids] of owners) {
    if (ids.length < 2) continue;
    const key = [...ids].sort().join('+');
    if (!seamGroups.has(key)) seamGroups.set(key, { depends_on: [...ids].sort(), covers: [] });
    seamGroups.get(key).covers.push(cover);
  }
  let s = 0;
  for (const group of seamGroups.values()) {
    s += 1;
    units.push({
      id: `S${s}`,
      kind: 'seam',
      desc: `Seam between ${group.depends_on.join(', ')}: interactions in shared files`,
      covers: group.covers,
      depends_on: group.depends_on,
      required: true,
      roles: ['technical'],
      status: 'NOT_RUN',
    });
  }

  // The free review; on a large PR it is either 1 risk-focused top-N unit
  // (when P0 covers all files) or split into parts of related files.
  units.push(...huntUnits(reviewableFiles, process.env, { risks }));

  const required_coverage = [...new Set(units.flatMap((u) => u.covers))].sort();
  return { units, required_coverage, errors };
}

// The single-agent baseline: one unit over every reviewable file (and every
// review item, graded by a business reviewer when there are items), no
// orphans, seams or viewpoints. Used to measure what the multi-agent waves add.
function singleAgentUnits(reviewableFiles, items) {
  const hasItems = Boolean(items && items.length);
  const unit = {
    id: hasItems ? 'B1' : 'T1',
    kind: hasItems ? 'business' : 'technical',
    desc: 'Single-agent baseline: the whole change, one reviewer.',
    covers: [...reviewableFiles.map((f) => `file:${f}`), ...(hasItems ? items.map((i) => i.id) : [])],
    depends_on: [],
    required: true,
    roles: [hasItems ? 'business' : 'technical'],
    status: 'NOT_RUN',
  };
  const plan = { schema_version: '1.0', hypotheses: [], units: [{ id: unit.id, kind: unit.kind, desc: unit.desc, files: reviewableFiles, items: hasItems ? items.map((i) => i.id) : [] }], gaps: [], notes: 'single-agent baseline (no planner)' };
  return { units: [unit], required_coverage: [...unit.covers].sort(), errors: [], plan };
}

// The free-review baseline: only the whole-PR free reviews (one per lens of
// ARW_HUNT_LENSES, plus the plain review), no planner, units or seams. Used
// to measure what the planned units add over several independent reads.
// Review items are not graded here, so a spec with risky items leaves the
// review incomplete.
function freeReviewUnits(reviewableFiles, { risks = null } = {}) {
  let units = huntUnits(reviewableFiles, process.env, { risks });
  if (!units.length) units = huntUnits(reviewableFiles, { ...process.env, ARW_HUNT_LENSES: '1' }, { risks });
  const plan = { schema_version: '1.0', hypotheses: [], units: [], gaps: [], notes: 'free-review baseline (no planner)' };
  return { units, required_coverage: [...new Set(units.flatMap((u) => u.covers))].sort(), errors: [], plan };
}

function renderPlanMarkdown({ identity, plan, units, items, reviewable, skipped }) {
  const out = [];
  out.push(`# Review plan — ${identity.repo}#${identity.pr}`, '');
  out.push(`${identity.title}`, '', `- head: \`${identity.head_sha}\``, `- base (merge-base): \`${identity.base_sha}\``);
  out.push(`- ticket: ${identity.ticket || '(none found)'}`, `- review items: ${items && items.length ? items.length : 'none (no ticket spec or requirements)'}`, '');
  out.push('## Hypotheses', '');
  if (!plan.hypotheses.length) out.push('(none)');
  plan.hypotheses.forEach((h) => out.push(`- **${h.id}** [${h.confidence}] ${h.statement}${h.items.length ? ` — ${h.items.join(', ')}` : ''}`));
  out.push('', '## Units', '', '| Unit | Kind | Roles | Covers | Viewpoint checks | Callers | Depends on | Description |', '|---|---|---|---|---|---|---|---|');
  for (const u of units) {
    out.push(`| ${u.id} | ${u.kind} | ${u.roles.join(', ')} | ${u.covers.length} | ${(u.checks || []).join(', ') || '—'} | ${(u.impacts || []).map((c) => c.id).join(', ') || '—'} | ${u.depends_on.join(', ') || '—'} | ${u.desc.replace(/\|/g, '\\|')} |`);
  }
  out.push('', `## Coverage ledger (${reviewable.length} reviewable files)`, '');
  for (const f of reviewable) {
    const owners = units.filter((u) => u.covers.includes(`file:${f}`)).map((u) => u.id);
    out.push(`- \`${f}\` → ${owners.join(', ')}`);
  }
  if (skipped.length) out.push('', '## Not reviewable', '', ...skipped.map((f) => `- \`${f}\``));
  const groups=units.flatMap(u=>u.chunks||[]);
  if (groups.length) {
    out.push('', '## Reviewer checkpoints', '',
      ...groups.map(g=>'- '+g.id+' · '+g.paths.length+' paths · '+g.lines+' changed lines · '+g.callers.length+' callers · '+g.sites.length+' checklist sites'),
      ...units.flatMap(u=>u.caller_gaps||[]).map(g=>'- Open obligation · '+g));
  }
  out.push('', '## Gaps called out by the planner', '');
  out.push(...(plan.gaps.length ? plan.gaps.map((g) => `- ${g}`) : ['(none)']));
  if (plan.notes) out.push('', '## Notes', '', plan.notes);
  return `${out.join('\n')}\n`;
}

// Patch a cached plan across pushes when a few files are added or removed so
// unchanged units keep their IDs and carry their packets over. Newly added
// files fall into orphan unit(s) via buildUnits; returns null if the change
// is too wide or drops a business unit's files.
function patchPlan(cachedPlan, reviewableFiles, items) {
  if (!cachedPlan || !Array.isArray(cachedPlan.units) || !cachedPlan.units.length) return null;
  const current = new Set(reviewableFiles);
  const oldFiles = new Set(cachedPlan.units.flatMap((u) => u.files || []));
  let removed = 0;
  for (const f of oldFiles) if (!current.has(f)) removed += 1;
  let added = 0;
  for (const f of current) if (!oldFiles.has(f)) added += 1;
  if (removed + added > Math.max(2, Math.floor(reviewableFiles.length / 2))) return null;

  const units = [];
  for (const u of cachedPlan.units) {
    const kept = (u.files || []).filter((f) => current.has(f));
    if (!kept.length) {
      if (u.kind === 'business' && (u.items || []).length) return null;
      continue;
    }
    units.push({ ...u, files: kept });
  }
  if (!units.length) return null;
  const itemIds = new Set((items || []).map((i) => i.id));
  for (const u of units) {
    if ((u.items || []).some((id) => !itemIds.has(id))) return null;
  }
  return { ...cachedPlan, units };
}

const COALESCE_TRIGGER_UNITS = 12;
const COALESCE_MAX_FILES = 6;
const COALESCE_MAX_LINES = 400;
const COALESCE_PROTECTED_RISK = 100;
const COALESCE_TAIL_RISK = 30;
const SUBSTANTIVE_KINDS = new Set(['business', 'technical', 'orphan']);

function unitFiles(u) {
  return (u.covers || []).filter((c) => c.startsWith('file:')).map((c) => c.slice(5));
}

function fileLang(p) {
  const ext = path.posix.extname(p || '').toLowerCase();
  if (ext === '.py') return 'python';
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) return 'jsts';
  if (['.java', '.kt', '.kts'].includes(ext)) return 'jvm';
  if (ext === '.go') return 'go';
  if (ext === '.rs') return 'rust';
  if (ext === '.swift') return 'swift';
  if (ext === '.rb') return 'ruby';
  if (ext === '.cs') return 'csharp';
  if (['.c', '.cc', '.cpp', '.h', '.hpp'].includes(ext)) return 'cpp';
  return ext || 'other';
}

function primaryLang(files) {
  const counts = new Map();
  for (const f of files) {
    const l = fileLang(f);
    counts.set(l, (counts.get(l) || 0) + 1);
  }
  let best = 'other';
  let bestN = -1;
  for (const [l, n] of counts) {
    if (n > bestN || (n === bestN && l < best)) {
      best = l;
      bestN = n;
    }
  }
  return best;
}

function modulePrefix(p, depth = 2) {
  const dir = path.posix.dirname(p || '');
  if (!dir || dir === '.') return '.';
  return dir.split('/').filter(Boolean).slice(0, depth).join('/');
}

function changedLinesByFile(parsed) {
  const out = new Map();
  for (const f of parsed || []) {
    let n = 0;
    for (const h of f.hunks || []) {
      for (const l of h.lines || []) if (l.type === '+' || l.type === '-') n += 1;
    }
    out.set(f.path, n);
  }
  return out;
}

// Deterministically coalesce tiny low-risk micro-units on large PRs (>12
// substantive units) while preserving high-risk, lead-bearing, item-bearing,
// and >=4-file units untouched. 100% file coverage is preserved.
function coalesceSmallUnits(units, { parsed = [], impact = null, cochange = null, env = process.env, singleRole = false } = {}) {
  if (!Array.isArray(units) || (env && env.ARW_COALESCE_UNITS === 'off')) {
    return { units, coalesced: false, merged: 0 };
  }
  const substantiveCount = units.filter((u) => SUBSTANTIVE_KINDS.has(u.kind)).length;
  if (substantiveCount <= COALESCE_TRIGGER_UNITS) {
    return { units, coalesced: false, merged: 0 };
  }

  const lineMap = changedLinesByFile(parsed);
  const linesOf = (files) => files.reduce((sum, f) => sum + (lineMap.get(f) || 0), 0);

  // Build undirected file coupling graph from impact edges + co-change partners.
  const coupled = new Map();
  const linkFiles = (a, b) => {
    if (!a || !b || a === b) return;
    if (!coupled.has(a)) coupled.set(a, new Set());
    if (!coupled.has(b)) coupled.set(b, new Set());
    coupled.get(a).add(b);
    coupled.get(b).add(a);
  };
  for (const e of (impact && impact.edges) || []) {
    if (e && e.from && e.to) linkFiles(e.from.path, e.to.path);
  }
  for (const p of (cochange && cochange.partners) || []) {
    const src = p && (p.file || p.source);
    if (src && p.partner) linkFiles(src, p.partner);
  }

  // Clone units so callers never observe partial mutation.
  const working = units.map((u) => ({
    ...u,
    covers: [...(u.covers || [])],
    depends_on: [...(u.depends_on || [])],
    roles: [...(u.roles || [])],
  }));

  // Snapshot original protection flags before any merges occur.
  const isInitiallyProtected = (u) => {
    if (!SUBSTANTIVE_KINDS.has(u.kind)) return true;
    if ((u.risk || 0) >= COALESCE_PROTECTED_RISK) return true;
    if ((u.leads || []).length > 0) return true;
    if ((u.covers || []).some((c) => !c.startsWith('file:'))) return true;
    if (unitFiles(u).length >= 4) return true;
    return false;
  };
  const protectedIds = new Set(working.filter(isInitiallyProtected).map((u) => u.id));
  const mergedInto = new Map(); // absorbed unit id -> surviving unit id

  const canMerge = (a, b) => {
    if (!a || !b || a === b) return false;
    if (protectedIds.has(a.id) || protectedIds.has(b.id)) return false;
    const fa = unitFiles(a);
    const fb = unitFiles(b);
    if (!fa.length || !fb.length) return false;
    // At least one side must be a micro-unit (<= 2 files).
    if (fa.length > 2 && fb.length > 2) return false;
    if (primaryLang(fa) !== primaryLang(fb)) return false;
    const combined = [...new Set([...fa, ...fb])];
    if (combined.length > COALESCE_MAX_FILES) return false;
    if (linesOf(combined) > COALESCE_MAX_LINES) return false;
    return true;
  };

  const kindRank = { business: 3, technical: 2, orphan: 1 };
  const mergePair = (a, b) => {
    // Keep the higher-priority kind (or higher risk / earlier id) as survivor.
    const [keep, drop] = ((kindRank[b.kind] || 0) > (kindRank[a.kind] || 0)) ? [b, a] : [a, b];
    keep.covers = [...new Set([...keep.covers, ...drop.covers])];
    keep.roles = [...new Set([...keep.roles, ...drop.roles])];
    if (singleRole && keep.roles.length > 1) {
      keep.roles = [keep.roles.includes('business') ? 'business' : 'technical'];
    }
    keep.risk = (keep.risk || 0) + (drop.risk || 0);
    const fromIds = [...(keep.coalesced_from || [keep.id]), ...(drop.coalesced_from || [drop.id])];
    keep.coalesced_from = [...new Set(fromIds)];
    const combinedDesc = `${keep.desc}; ${drop.desc}`;
    keep.desc = combinedDesc.length > 240 ? `${combinedDesc.slice(0, 237)}...` : combinedDesc;
    mergedInto.set(drop.id, keep.id);
    for (const [k, v] of mergedInto) if (v === drop.id) mergedInto.set(k, keep.id);
    const idx = working.indexOf(drop);
    if (idx >= 0) working.splice(idx, 1);
    return keep;
  };

  const currentSubstantive = () => working.filter((u) => SUBSTANTIVE_KINDS.has(u.kind));
  let merged = 0;

  const runPass = (matcher, { allowOnlyOneFile = false, maxRisk = Infinity } = {}) => {
    let progress = true;
    while (progress) {
      progress = false;
      const subs = currentSubstantive().filter((u) => !protectedIds.has(u.id));
      for (let i = 0; i < subs.length && !progress; i += 1) {
        const a = subs[i];
        if (!working.includes(a)) continue;
        const fa = unitFiles(a);
        if (allowOnlyOneFile && fa.length > 1 && !a.coalesced_from) continue;
        if ((a.risk || 0) >= maxRisk && !a.coalesced_from) continue;
        for (let j = i + 1; j < subs.length; j += 1) {
          const b = subs[j];
          if (!working.includes(b)) continue;
          const fb = unitFiles(b);
          if (allowOnlyOneFile && fb.length !== 1) continue;
          if ((b.risk || 0) >= maxRisk) continue;
          if (!canMerge(a, b)) continue;
          if (!matcher(a, b, fa, fb)) continue;
          mergePair(a, b);
          merged += 1;
          progress = true;
          break;
        }
      }
    }
  };

  // Tier 1: impact or co-change coupled units.
  runPass((_a, _b, fa, fb) => {
    const fbSet = new Set(fb);
    return fa.some((f) => {
      const partners = coupled.get(f);
      if (!partners) return false;
      for (const p of partners) if (fbSet.has(p)) return true;
      return false;
    });
  });

  // Tier 2a: exact parent directory match.
  runPass((_a, _b, fa, fb) => {
    const dirsA = new Set(fa.map((f) => path.posix.dirname(f)));
    return fb.some((f) => dirsA.has(path.posix.dirname(f)));
  });

  // Tier 2b: same 2-segment module prefix.
  runPass((_a, _b, fa, fb) => {
    const modsA = new Set(fa.map((f) => modulePrefix(f, 2)));
    return fb.some((f) => modsA.has(modulePrefix(f, 2)));
  });

  // Tier 3a: low-risk 1-file tail sharing top-level directory.
  runPass((_a, _b, fa, fb) => {
    const rootsA = new Set(fa.map((f) => modulePrefix(f, 1)));
    return fb.some((f) => rootsA.has(modulePrefix(f, 1)));
  }, { allowOnlyOneFile: true, maxRisk: COALESCE_TAIL_RISK });

  // Tier 3b: remaining low-risk 1-file tail with same language.
  runPass(() => true, { allowOnlyOneFile: true, maxRisk: COALESCE_TAIL_RISK });

  if (!merged) return { units, coalesced: false, merged: 0 };

  // Remap seam dependencies after merging; drop seams that collapsed to <2 parents and dedupe identical seams.
  const resolveId = (id) => {
    let cur = id;
    while (mergedInto.has(cur)) cur = mergedInto.get(cur);
    return cur;
  };
  const seenSeams = new Map();
  const finalUnits = [];
  for (const u of working) {
    if (u.kind !== 'seam') {
      finalUnits.push(u);
      continue;
    }
    const deps = [...new Set((u.depends_on || []).map(resolveId))].sort();
    if (deps.length < 2) continue;
    const key = deps.join('+');
    if (seenSeams.has(key)) {
      const prev = seenSeams.get(key);
      prev.covers = [...new Set([...prev.covers, ...u.covers])];
      continue;
    }
    u.depends_on = deps;
    u.desc = `Seam between ${deps.join(', ')}: interactions in shared files`;
    seenSeams.set(key, u);
    finalUnits.push(u);
  }

  return { units: finalUnits, coalesced: true, merged };
}

// Attach matching execution flow spines onto substantive units and create up to
// 2 bounded W2 full-flow units (F1, F2) when flows cross unit or diff bounds,
// or 1 W2 witness flow unit (F1, witness=true) when fan-out is capped.
function attachAndBuildFlowUnits(units, flowData, { env = process.env } = {}) {
  if (!Array.isArray(units) || !flowData) return { units, added: 0 };
  const mode = String((env && env.ARW_FULL_FLOW) || 'auto').trim().toLowerCase();
  if (mode === 'off') return { units, added: 0 };

  const substantive = units.filter((u) => SUBSTANTIVE_KINDS.has(u.kind));
  const attachList = (flowList) => {
    const attachedByFlow = new Map();
    for (const flow of flowList) {
      const flowFiles = new Set(flow.files || []);
      const changedFiles = new Set(flow.changed_files || []);
      const depIds = [];
      for (const u of substantive) {
        const uFiles = unitFiles(u);
        const touchesChanged = uFiles.some((p) => changedFiles.has(p));
        const touchesAny = touchesChanged || uFiles.some((p) => flowFiles.has(p));
        if (touchesAny) {
          if (!Array.isArray(u.flows)) u.flows = [];
          if (!u.flows.some((x) => x.id === flow.id)) u.flows.push(flow);
        }
        if (touchesChanged) depIds.push(u.id);
      }
      attachedByFlow.set(flow.id, [...new Set(depIds)].sort());
    }
    return attachedByFlow;
  };

  const hasCrossBoundaryContext = (f) => Boolean(
    f &&
    ((Array.isArray(f.entity_siblings) && f.entity_siblings.length > 0) ||
      (Array.isArray(f.async_consumers) && f.async_consumers.length > 0) ||
      (Array.isArray(f.downstream_repos) && f.downstream_repos.length > 0)),
  );

  if (flowData.fanout_capped) {
    const witnesses = Array.isArray(flowData.witness_flows) ? flowData.witness_flows : [];
    if (!witnesses.length) return { units, added: 0 };
    const attachedByFlow = attachList(witnesses);
    const eligibleW = witnesses.filter((wf) => {
      const depIds = attachedByFlow.get(wf.id) || [];
      return depIds.length && (mode === 'on' || depIds.length >= 2 || wf.crosses_outside_diff === true || hasCrossBoundaryContext(wf));
    });
    if (!eligibleW.length) return { units, added: 0 };
    const files = [...new Set(eligibleW.flatMap((f) => f.files || []).filter(Boolean))];
    if (!files.length) return { units, added: 0 };
    const deps = [...new Set(eligibleW.flatMap((f) => attachedByFlow.get(f.id) || []))].sort();
    const totalEp = flowData.entrypoints || eligibleW[0].witness_of || eligibleW.length;
    const summary = eligibleW.map((f) => `${f.entrypoint.label} (${f.entrypoint.symbol})`).join('; ');
    const rawDesc = `Contract-preservation + top-${eligibleW.length} witness full-flow review (of ${totalEp} entrypoints): ${summary}`;
    const desc = rawDesc.length > 240 ? `${rawDesc.slice(0, 220)}...` : rawDesc;
    units.push({
      id: 'F1',
      kind: 'flow',
      witness: true,
      witness_of: totalEp,
      desc,
      covers: files.map((p) => `file:${p}`),
      depends_on: deps,
      roles: ['technical'],
      required: true,
      status: 'NOT_RUN',
      checks: [],
      impacts: [],
      leads: [],
      flows: eligibleW,
    });
    return { units, added: 1 };
  }

  if (!Array.isArray(flowData.flows) || !flowData.flows.length) {
    return { units, added: 0 };
  }
  const attachedByFlow = attachList(flowData.flows);

  const eligible = [];
  for (const flow of flowData.flows) {
    const depIds = attachedByFlow.get(flow.id) || [];
    if (!depIds.length) continue;
    if (mode === 'on' || depIds.length >= 2 || flow.crosses_outside_diff === true || hasCrossBoundaryContext(flow)) {
      eligible.push({ ...flow, _depIds: depIds });
    }
  }
  if (!eligible.length) return { units, added: 0 };

  // Group eligible flows by entrypoint file or overlapping parent dependencies,
  // then consolidate into at most 2 Flow Units (F1, F2).
  const groups = [];
  for (const ef of eligible) {
    const epFile = ef.entrypoint && ef.entrypoint.path;
    const match = groups.find(
      (g) => (epFile && g.epFiles.has(epFile)) || ef._depIds.some((d) => g.depIds.has(d)),
    );
    if (match) {
      match.flows.push(ef);
      if (epFile) match.epFiles.add(epFile);
      for (const d of ef._depIds) match.depIds.add(d);
    } else {
      groups.push({
        flows: [ef],
        epFiles: new Set(epFile ? [epFile] : []),
        depIds: new Set(ef._depIds),
      });
    }
  }
  while (groups.length > 2) {
    const tail = groups.pop();
    const target = groups[1];
    target.flows.push(...tail.flows);
    for (const p of tail.epFiles) target.epFiles.add(p);
    for (const d of tail.depIds) target.depIds.add(d);
  }

  let added = 0;
  for (let i = 0; i < groups.length; i += 1) {
    const groupFlows = groups[i].flows;
    const files = [...new Set(groupFlows.flatMap((f) => f.files || []).filter(Boolean))];
    if (!files.length) continue;
    const deps = [...new Set(groupFlows.flatMap((f) => f._depIds))].sort();
    const summary = groupFlows
      .map((f) => `${f.entrypoint.label} (${f.entrypoint.symbol})`)
      .join('; ');
    const desc = `Full-flow review: ${summary}`.length > 240 ? `Full-flow review: ${summary.slice(0, 220)}...` : `Full-flow review: ${summary}`;
    units.push({
      id: `F${added + 1}`,
      kind: 'flow',
      desc,
      covers: files.map((p) => `file:${p}`),
      depends_on: deps,
      roles: ['technical'],
      required: true,
      status: 'NOT_RUN',
      checks: [],
      impacts: [],
      leads: [],
      flows: groupFlows.map(({ _depIds, ...clean }) => clean),
    });
    added += 1;
  }

  return { units, added };
}

module.exports = { buildUnits, coalesceSmallUnits, attachAndBuildFlowUnits, patchPlan, singleAgentUnits, freeReviewUnits, smallPrUnits, isSmallPr, huntUnits, renderPlanMarkdown, VIEWPOINTS, LENSES };
