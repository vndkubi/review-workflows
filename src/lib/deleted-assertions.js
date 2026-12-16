'use strict';
const { isTest } = require('./static-evidence');

// Match changed assertion statements one-to-one across test files. Moving a check
// into a helper can change the subject, but should retain its expected value.
function signature(text) {
  const code = text.trim().replace(/;$/, '').replace(/\s+/g, '');
  const node = code.match(/^(?:await)?assert(?:\.([a-zA-Z]+))?\((.*)\)$/);
  const jest = code.match(/^expect\((.+)\)\.(not\.)?(\w+)\((.*)\)$/);
  if (jest) return [(jest[2] || '') + (/^to(?:Be|Equal|StrictEqual)$/.test(jest[3]) ? 'equal' : jest[3]), jest[1], jest[4]];
  if (!node) return null;
  const method = (node[1] || 'ok').toLowerCase();
  const args = node[2].split(',');
  const kind = /^(?:deep)?(?:strict)?equals?$/.test(method) ? 'equal' : method;
  if (kind === 'ok' && args[0].includes('===')) return ['equal', ...args[0].split('===')];
  return [kind, args[0], args[1] || ''];
}

function detectDeletedAssertions(parsedDiff, { matchTest = isTest } = {}) {
  const removed = [], added = [];
  const parameters = new Set();
  for (const file of parsedDiff) {
    if (!file.path || file.binary || !/\.[cm]?[jt]sx?$/i.test(file.path) || !matchTest(file.path)) continue;
    for (const hunk of file.hunks) for (const [i, line] of hunk.lines.entries()) {
      if (line.type !== '-' && line.type !== '+') continue;
      if (line.type === '+') {
        const helper = line.text.match(/^\s*function\s+\w+\s*\(\s*(\w+)\s*\)/);
        if (helper) parameters.add(file.path + '\0' + helper[1]);
      }
      let statement = line.text;
      // Bounded lookahead for a call split across changed lines.
      if (/^\s*(?:await\s+)?(?:assert(?:\.\w+)?|expect)\s*\(/.test(statement)) {
        for (let j = i+1; j <= i+8 && !/\)\s*;?\s*$/.test(statement); j++) {
          if (hunk.lines[j]?.type !== line.type) break;
          statement += hunk.lines[j].text;
        }
      }
      const sig = signature(statement);
      if (sig) (line.type === '-' ? removed : added).push({ path: file.path, old_line: line.old_line, sig });
    }
  }
  // Only relax the subject for newly declared helper parameters.
  // An unrelated assertion with the same expected value cannot balance a deletion.
  let unmatched = removed;
  for (const exact of [true, false]) {
    const key = ([kind, subject, expected]) => JSON.stringify([kind,
      !exact && expected && /^\w+$/.test(subject) ? null : subject, expected]);
    const pool = new Map();
    for (const item of added) {
      if (item.used || (!exact && !parameters.has(item.path + '\0' + item.sig[1]))) continue;
      const k = key(item.sig);
      if (!pool.has(k)) pool.set(k, []);
      pool.get(k).push(item);
    }
    unmatched = unmatched.filter(({ sig }) => {
      const match = pool.get(key(sig))?.pop();
      if (!match) return true;
      match.used = true;
      return false;
    });
  }
  return unmatched.map(({ path, old_line }) => ({ path, old_line }));
}
module.exports = { detectDeletedAssertions };
