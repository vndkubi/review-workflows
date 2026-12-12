'use strict';

// A sensitivity check only. A finding may legitimately explain several labels.
// Each augmenting path can move a previous match to free up a shared finding.
function matchingSize(edges) {
  const owner = new Map();
  function assign(label, seen) {
    for (const id of edges[label]) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (!owner.has(id) || assign(owner.get(id), seen)) {
        owner.set(id, label);
        return true;
      }
    }
    return false;
  }
  for (let i = 0; i < edges.length; i++) assign(i, new Set());
  return owner.size;
}

function calibrate(card) {
  const warnings = [];
  let expected = 0, hits = 0, distinct = 0, near = 0, nearLabels = 0, gaps = 0;
  let incomplete = false;
  for (const c of card.cases || []) {
    if (c.status === 'NO_RESULT' || c.gap) {
      gaps++;
      continue;
    }
    const labels = c.details?.expected || [];
    const n = c.scored_expected ?? c.expected ?? labels.length;
    expected += n;
    if (n !== labels.length || (!c.details?.expected && c.expected == null)) incomplete = true;
    const matched = new Map(), candidates = new Map(), edges = [];
    const warn = (code, label_ids, finding_ids) =>
      warnings.push({ case_id: c.id, repeat: c.repeat || 1, code, label_ids, finding_ids });
    for (const e of labels) {
      const ids = [...new Set((e.found ? e.by : e.near) || [])];
      if (typeof e.found !== 'boolean' || (e.found && !ids.length)) incomplete = true;
      if (e.found) {
        edges.push(ids);
        if (ids.length > 1) warn('MULTI_FINDING_HIT', [e.id], ids);
        if (e.approx) warn('APPROX_MATCH', [e.id], ids);
      } else if (ids.length) nearLabels++;
      const index = e.found ? matched : candidates;
      for (const id of ids) {
        if (!index.has(id)) index.set(id, []);
        index.get(id).push(e.id);
      }
    }
    for (const [id, ids] of matched) if (ids.length > 1) warn('MULTI_LABEL_HIT', ids, [id]);
    for (const [id, ids] of candidates) if (ids.length > 1) warn('SHARED_NEAR_MISS', ids, [id]);
    hits += matchingSize(edges);
    distinct += matched.size;
    near += candidates.size;
  }
  if (card.totals?.scored_expected != null && card.totals.scored_expected !== expected) incomplete = true;
  return {
    scored_expected: expected, gaps, incomplete, warnings,
    one_to_one_hits: incomplete ? null : hits,
    one_to_one_recall: !incomplete && expected ? hits / expected : null,
    distinct_matched_findings: distinct, near_labels: nearLabels, distinct_near_findings: near,
  };
}

function renderCalibration(a) {
  const recall = a.one_to_one_recall == null ? 'UNKNOWN' : (100 * a.one_to_one_recall).toFixed(2) + '%';
  return [
    'CALIBRATION (diagnostic only' + (a.incomplete ? ', partial data' : '') + ')',
    `One-to-one recall: ${recall} (${a.one_to_one_hits ?? '?'}/${a.scored_expected}) | Distinct matched findings: ${a.distinct_matched_findings} | Gaps: ${a.gaps}`,
    `Near labels: ${a.near_labels} | Distinct near findings: ${a.distinct_near_findings}`,
    ...a.warnings.map(w => `- ${w.case_id} (r${w.repeat}) ${w.code} ${w.label_ids.join(', ')} <-> ${w.finding_ids.join(', ')}`),
  ];
}

module.exports = { calibrate, renderCalibration };
