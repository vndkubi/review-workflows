'use strict';

// A root belongs to one PR. Missing root IDs preserve independent labels.
function quality(cases) {
  let positive = 0, full = 0, total = 0, roots = 0, detected = 0;
  for (const c of cases) {
    const labels = c.details?.expected || [];
    if (!labels.length) continue;
    const seen = new Map();
    for (const e of labels) {
      const key = e.root_cause_id ? 'root:'+e.root_cause_id : 'label:'+e.id;
      seen.set(key, seen.get(key) || e.found);
    }
    positive++;
    if (labels.every(e=>e.found)) full++;
    total += labels.filter(e=>e.found).length / labels.length;
    roots += seen.size;
    detected += [...seen.values()].filter(Boolean).length;
  }
  return {positive, full, macro: positive ? total/positive : null, roots, root_recall: roots ? detected/roots : null};
}

module.exports = {quality};
