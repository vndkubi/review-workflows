'use strict';

// Use the same item binding for the dashboard and an explicit offline archive.
const { sha256 } = require('./util');

function reviewItemsEntry(context, validation, bytes, items) {
  if (context.context_id !== validation.context_id || context.context_digest !== validation.context_digest) return null;
  if (!Array.isArray(context.inputs)) return null;
  const entry = context.inputs.find(i => i?.id === 'review-items' && i.snapshot === 'inputs/review-items.txt');
  if (!entry || !bytes || sha256(bytes) !== entry.sha256 || !Array.isArray(items) || !items.every(i => i?.id)) return null;
  const byId = new Map(items.map(i => [i.id, i.kind]));
  if (byId.size !== items.length || validation.items.some(i => !byId.has(i.id) || byId.get(i.id) !== i.kind)) return null;
  return entry;
}

// An item can be answered by several roles and units. Never use another
// answer to fill a missing citation, even if the verdicts happen to agree.
function specAnswers(validation, packets) {
  const key = (item, row) => JSON.stringify([item, row.unit_id, row.role]);
  const index = new Map();
  for (const row of packets) {
    const p = row.packet;
    if (p.context_digest !== validation.context_digest || p.unit_id !== row.unit_id || p.role !== row.role) continue;
    if (!Array.isArray(p.item_verdicts)) continue;
    for (const answer of p.item_verdicts) {
      const id = key(answer.item, row);
      index.set(id, index.has(id) ? null : answer);
    }
  }
  return (item, note) => {
    const answer = index.get(key(item, note));
    const matches = answer && answer.verdict === note.verdict && answer.note === note.note &&
      require('node:util').isDeepStrictEqual(answer.before, note.before) && Array.isArray(answer.evidence);
    return { ...note, evidence: matches ? answer.evidence : null };
  };
}

module.exports = { reviewItemsEntry, specAnswers };
