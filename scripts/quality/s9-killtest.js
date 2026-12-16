'use strict';
const { parsePatch } = require('../../src/lib/patch');
const { detectDeletedAssertions } = require('../../src/lib/deleted-assertions');
const { main } = require('./m4-report');

// Authored contrast cases. Labels describe the intended edit, never inferred from detector output.
const deletions = [
  ['status check removed', 'assert.equal(status, 403)', 'log(status)'],
  ['throw check commented', 'assert.throws(run)', '// assert.throws(run)'],
  ['weaker predicate', 'assert.equal(count, 10)', 'assert.ok(count)'],
  ['unrelated replacement', 'expect(result).toBe(7)', 'expect(other).toBe(8)'],
  ['one duplicate dropped', 'assert.ok(valid)\nassert.ok(valid)', 'assert.ok(valid)'],
];
const refactors = [
  ['move across files', 'assert.equal(code, 200)', 'assert.equal(code, 200)', 'test/helper.test.js'],
  ['helper extraction', 'assert.equal(total, 9)', 'check(total)\nfunction check(actual) {\n  assert.equal(actual, 9)\n}'],
  ['rename assertion method', 'assert.equal(x, 2)', 'assert.strictEqual(x, 2)'],
  ['deep comparison', 'assert.equal(obj, target)', 'assert.deepEqual(obj, target)'],
  ['strict deep comparison', 'assert.deepEqual(rows, data)', 'assert.deepStrictEqual(rows, data)'],
  ['formatting', 'assert.ok(ready);', '  assert.ok( ready )'],
  ['framework migration', 'assert.equal(x, 0)', 'expect(x).toBe(0)'],
  ['matcher change', 'expect(rows).toEqual(data)', 'expect(rows).toStrictEqual(data)'],
  ['strict predicate', 'assert.ok(x === 9)', 'assert.equal(x, 9)'],
  ['renamed result', 'assert.equal(before, false)', 'assert.equal(after, false)'],
  ['reorder', 'assert.ok(x)\nassert.ok(y)', 'assert.ok(y)\nassert.ok(x)'],
  ['keep negation', 'expect(x).not.toBe(1)', 'expect(x).not.toEqual(1)'],
  ['async wrapper', 'assert.rejects(run)', 'await assert.rejects(run)'],
  ['function rename', 'function oldTest() {\nassert.match(id, /ok/)\n}', 'function newTest() {\nassert.match(id, /ok/)\n}'],
  ['multiline layout', 'assert.equal(price, 12)', 'assert.equal(\n  price,\n  12\n)'],
];
function patch(file, before, after) {
  const lines = (s, sign) => s ? s.split('\n').map(x => sign + x) : [];
  const minus = lines(before, '-'), plus = lines(after, '+');
  return ['diff --git a/' + file + ' b/' + file, '--- a/' + file, '+++ b/' + file,
    '@@ -1,' + minus.length + ' +1,' + plus.length + ' @@', ...minus, ...plus].join('\n');
}
function buildReport() {
  const cases = [];
  for (const [label, edits] of Object.entries({ deletion: deletions, refactor: refactors })) {
    for (const [name, before, after, moved] of edits) {
      const diff = patch('test/order.test.js', before, moved ? '' : after) + (moved ? '\n' + patch(moved, '', after) : '');
      const detected = detectDeletedAssertions(parsePatch(diff)).length > 0;
      cases.push({ name, label, diff, detected });
    }
  }
  const hits = label => cases.filter(c => c.label === label && c.detected).length;
  const caught = hits('deletion'), false_positives = hits('refactor');
  const go = caught / deletions.length >= .8 && false_positives / refactors.length <= .1;
  return { provenance: 'Synthetic development controls, single-line JS assertions. No holdout.',
    cases, deletions: deletions.length, refactors: refactors.length, caught, false_positives, verdict: go ? 'GO' : 'STOP / NO-GO' };
}
function render(r) {
  return ['# S9 — ' + r.verdict, '', r.provenance,
    'Caught: ' + r.caught + '/' + r.deletions + '. Refactor false positives: ' + r.false_positives + '/' + r.refactors,
    '', 'Edit | Label | Detected', '---|---|---', ...r.cases.map(c => [c.name,c.label,c.detected].join(' | '))].join('\n');
}
if (require.main === module) main(buildReport, render);
module.exports = { buildReport, detectDeletedAssertions };
