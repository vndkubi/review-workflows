'use strict';
// Pure leaf module: deterministic exact frozen materialization and reference
// classification. Never reads disk, never calls git, never imports other src/lib modules.

const CHANGED_FILES_HEADER = /^## Changed files \(\d+\)$/;
const PACK_TRAILING_TAG = / \[[a-z0-9_-]+\]$/;
const MODIFIED_ROW = /^M \S+ \(\+\d+ -\d+\) \[\d+ lines at head\] \[[a-z0-9_-]+\]$/;
const PACK_FILE_PREFIX = /^[AMDRC]\s+\S+ \(\+\d+ -\d+\) \[\d+ lines at head\]/;
const ANNOTATED_EG_RE = /^(EG-[a-f0-9]{24}) at ([A-Za-z0-9_.$/-]+):([1-9]\d*)$/;

function exactFrozenRange(lines, start, end, quote) {
  if (!Array.isArray(lines) || !Number.isInteger(start) || !Number.isInteger(end) ||
      start < 1 || end < start || end > lines.length ||
      typeof quote !== 'string' || quote.includes('\r')) {
    return false;
  }
  return lines.slice(start - 1, end).join('\n') === quote;
}

function changedFilesBounds(packLines) {
  const headerIdx = packLines.findIndex((l) => CHANGED_FILES_HEADER.test(l));
  if (headerIdx < 0) return null;
  let endIdx = headerIdx + 1;
  while (endIdx < packLines.length && packLines[endIdx] !== '' && !packLines[endIdx].startsWith('## ')) {
    endIdx += 1;
  }
  if (endIdx <= headerIdx + 1) return null;
  // 1-based inclusive line numbers for file entries under "## Changed files (N)".
  return { from: headerIdx + 2, to: endIdx };
}

function materializePackQuote(ev, packLines) {
  if (!ev || typeof ev !== 'object' || ev.kind !== 'input' || ev.path !== 'evidence-pack') {
    return { applied: false, reason: 'NOT_EVIDENCE_PACK' };
  }
  if (!Array.isArray(packLines) || typeof ev.quote !== 'string') {
    return { applied: false, reason: 'INVALID_INPUT' };
  }
  if (ev.quote.includes('\r')) return { applied: false, reason: 'CRLF_MISMATCH' };
  const { start_line: start, end_line: end } = ev;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > packLines.length) {
    return { applied: false, reason: 'INVALID_RANGE' };
  }
  const bounds = changedFilesBounds(packLines);
  // Only a generated single-file row. Never trim a diff marker or search outside the cited range.
  if (bounds && bounds.from === bounds.to && start >= bounds.from - 1 && start <= bounds.from &&
      end >= bounds.from && end <= bounds.from + 1 && packLines[bounds.from] === '' &&
      packLines[bounds.from - 2] === '## Changed files (1)') {
    const row = packLines[bounds.from - 1];
    const prefix = start === bounds.from - 1 && ev.quote.startsWith('## Changed files (1)\n')
      ? '## Changed files (1)\n' : '';
    if (MODIFIED_ROW.test(row) &&
        ev.quote === prefix + '- ' + row) {
      return { applied: true, value: prefix + row, rule: 'PACK_LIST_BULLET',
        proof: { restored_lines: 1, start_line: start, end_line: end } };
    }
  }
  // For a range spanning the whole list, preserve whether the heading was
  // quoted. A single row without its final tag already matches as a substring.
  if (bounds && bounds.from < bounds.to && start === bounds.from - 1 && end === bounds.to && packLines[end] === '' &&
      packLines[start - 1] === `## Changed files (${end - start})`) {
    const rows = packLines.slice(start, end);
    const heading = packLines[start - 1] + '\n';
    const prefix = ev.quote.startsWith(heading) ? heading : '';
    if (rows.every(row => MODIFIED_ROW.test(row)) &&
        ev.quote === prefix + rows.map(row => row.replace(PACK_TRAILING_TAG, '')).join('\n')) {
      return { applied: true, value: prefix + rows.join('\n'), rule: 'PACK_LIST_LANGUAGE_TAGS',
        proof: { restored_lines: rows.length, start_line: start, end_line: end } };
    }
  }
  if (!bounds || start < bounds.from || end > bounds.to) {
    return { applied: false, reason: 'OUTSIDE_CHANGED_FILES_SECTION' };
  }
  const expected = packLines.slice(start - 1, end);
  const quoted = ev.quote.split('\n');
  if (quoted.length !== expected.length) {
    return { applied: false, reason: 'LINE_COUNT_MISMATCH' };
  }
  let restored = 0;
  for (let i = 0; i < expected.length; i += 1) {
    const full = expected[i];
    const actual = quoted[i];
    if (actual === full) continue;
    if (!PACK_FILE_PREFIX.test(full)) return { applied: false, reason: 'NOT_PACK_FILE_ROW' };
    const tag = PACK_TRAILING_TAG.exec(full);
    if (!tag) return { applied: false, reason: 'NO_GENERATED_TAG' };
    if (actual !== full.slice(0, tag.index)) return { applied: false, reason: 'NON_TAG_DIFFERENCE' };
    restored += 1;
  }
  if (!restored) return { applied: false, reason: 'ALREADY_EXACT' };
  return {
    applied: true,
    value: expected.join('\n'),
    rule: 'PACK_TRAILING_LANGUAGE_TAG',
    proof: { restored_lines: restored, start_line: start, end_line: end },
  };
}

function matchesAnnotatedLocation(ref, file, line) {
  const pathMatch = (p) => typeof p === 'string' && (p === file || p.endsWith('/' + file));
  if (pathMatch(ref.path) && ref.line === line) return true;
  if (Array.isArray(ref.locations)) {
    return ref.locations.some((loc) => loc && pathMatch(loc.path) && loc.line === line);
  }
  return false;
}

function matchesAnnotatedSource(selectedSources, ref, file, line) {
  const expectedRev = ref.revision || 'reviewed';
  return selectedSources.some((s) =>
    s && s.kind === 'code' && !s.repo && (s.revision || 'reviewed') === expectedRev &&
    typeof s.path === 'string' && (s.path === file || s.path.endsWith('/' + file)) &&
    Number.isInteger(s.start_line) && Number.isInteger(s.end_line) &&
    s.start_line <= line && line <= s.end_line
  );
}

function canonicalGraphReference(raw, refsById, selectedSources, linkageFn, contract) {
  if (typeof raw !== 'string') return { applied: false, reason: 'NOT_STRING' };
  const m = ANNOTATED_EG_RE.exec(raw);
  if (!m) return { applied: false, reason: 'NOT_ANNOTATED_EG' };
  const id = m[1];
  const file = m[2];
  const line = Number(m[3]);
  const ref = refsById instanceof Map ? refsById.get(id) : null;
  if (!ref) return { applied: false, reason: 'UNKNOWN_REF' };
  if (!matchesAnnotatedLocation(ref, file, line)) return { applied: false, reason: 'ANNOTATION_LOCATION_MISMATCH' };
  if (typeof linkageFn !== 'function' || !Array.isArray(selectedSources)) {
    return { applied: false, reason: 'MISSING_LINKAGE_FN' };
  }
  if (!matchesAnnotatedSource(selectedSources, ref, file, line)) {
    return { applied: false, reason: 'ANNOTATION_SOURCE_MISMATCH' };
  }
  const link = linkageFn(contract, ref, selectedSources);
  if (!link || !link.matched || link.missing > 0) return { applied: false, reason: 'UNLINKED_REF' };
  return {
    applied: true,
    value: id,
    rule: 'ANNOTATED_GRAPH_REF',
    proof: { id, file, line },
  };
}

function resolveFrozenPath(ev, frozenTreePaths, readLinesFn) {
  if (!ev || typeof ev !== 'object' || ev.kind !== 'code' || ev.repo) {
    return { applied: false, reason: 'NOT_LOCAL_CODE' };
  }
  if (typeof ev.path !== 'string' || !ev.path || ev.path.startsWith('/') || ev.path.includes('\\') || ev.path.split('/').includes('..')) {
    return { applied: false, reason: 'INVALID_PATH' };
  }
  if (!Array.isArray(frozenTreePaths) || typeof readLinesFn !== 'function' || typeof ev.quote !== 'string') {
    return { applied: false, reason: 'INVALID_INPUT' };
  }
  if (ev.quote.includes('\r')) return { applied: false, reason: 'CRLF_MISMATCH' };
  const base = ev.path.split('/').pop();
  const sameBase = frozenTreePaths.filter((p) => typeof p === 'string' && p.split('/').pop() === base);
  if (sameBase.length === 0) return { applied: false, reason: 'NOT_FOUND' };
  if (sameBase.length > 1) return { applied: false, reason: 'AMBIGUOUS_BASENAME' };
  const cand = sameBase[0];
  if (cand === ev.path) return { applied: false, reason: 'ALREADY_EXACT' };
  if (!cand.endsWith('/' + ev.path)) return { applied: false, reason: 'NON_SUFFIX_PATH' };

  const rev = ev.revision || 'reviewed';
  const targetLines = readLinesFn(cand, rev);
  if (!exactFrozenRange(targetLines, ev.start_line, ev.end_line, ev.quote)) {
    if (ev.revision === undefined) {
      const baseLines = readLinesFn(cand, 'base');
      if (exactFrozenRange(baseLines, ev.start_line, ev.end_line, ev.quote)) {
        return { applied: false, reason: 'BASE_HEAD_CONTENT_CONFLICT' };
      }
    }
    return { applied: false, reason: 'QUOTE_NOT_EXACT' };
  }
  return {
    applied: true,
    value: cand,
    rule: 'UNIQUE_FROZEN_PATH_SUFFIX',
    proof: { from: ev.path, to: cand, revision: rev },
  };
}

function classifyReferences({ contract, finding, linkage }) {
  const refsById = new Map((Array.isArray(contract?.refs) ? contract.refs : []).map((r) => [r.id, r]));
  const links = finding?.evidence_links;
  const evidence = Array.isArray(finding?.evidence) ? finding.evidence : [];
  const validSources = [];
  const seenSrc = new Set();
  for (const s of Array.isArray(links?.sources) ? links.sources : []) {
    if (s && typeof s === 'object' && Number.isInteger(s.evidence_index) && s.evidence_index >= 0 && s.evidence_index < evidence.length) {
      const sk = `${s.evidence_index}:${s.role}`;
      if (!seenSrc.has(sk)) {
        seenSrc.add(sk);
        validSources.push({ evidence_index: s.evidence_index, role: s.role });
      }
    }
  }
  const selectedSources = validSources.map((s) => evidence[s.evidence_index]);
  const linkedValid = { supports: [], counter_evidence: [] };
  const knownUnsupported = [];
  const unknown = [];
  const missingEndpoints = [];

  for (const role of ['supports', 'counter_evidence']) {
    for (const id of Array.isArray(links?.[role]) ? links[role] : []) {
      if (typeof id !== 'string') continue;
      const ref = refsById.get(id);
      if (!ref) {
        unknown.push({ id, role });
        continue;
      }
      const res = typeof linkage === 'function' ? linkage(contract, ref, selectedSources) : { matched: false, missing: 0 };
      if (res.missing > 0) missingEndpoints.push({ id, role, missing: res.missing });
      if (res.matched && res.missing === 0) linkedValid[role].push(id);
      else knownUnsupported.push({ id, role, matched: Boolean(res.matched), missing: res.missing || 0 });
    }
  }
  return { linkedValid, knownUnsupported, unknown, missingEndpoints, validSources, selectedSources };
}

module.exports = {
  exactFrozenRange,
  materializePackQuote,
  canonicalGraphReference,
  resolveFrozenPath,
  classifyReferences,
};
