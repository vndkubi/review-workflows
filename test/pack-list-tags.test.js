'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { canonicalizeCandidate, validateEvidence } = require('../src/lib/validate');
const { materializePackQuote } = require('../src/lib/evidence-materializer');

const title = '## Changed files (2)';
const a = 'M Item.java (+1 -5) [21 lines at head]';
const b = 'M gradle.properties (+1 -1) [29 lines at head]';
const lines = ['# Evidence pack', '', title, a + ' [java]', b + ' [other]', '', '## Diff'];
const sources = { inputIds: () => ['evidence-pack'], input: () => lines };
const ev = { kind: 'input', path: 'evidence-pack', start_line: 3, end_line: 5, quote: [title,a,b].join('\n') };

test('a complete modified-file list can recover omitted tags in its requested quote only', () => {
  const exact = { ...ev, quote: lines.slice(2,5).join('\n') };
  assert.ok(validateEvidence(ev, sources, 'test').length);
  for (const allowedPaths of [undefined, ['/evidence/1/quote'], ['/evidence/1'], ['/evidence/1/end_line']]) {
    const packet = { evidence: [{...ev}, {...ev}] };
    const options = { preserveEvidence: true, allowedPaths };
    canonicalizeCandidate(packet, sources, null, options);
    const allowed = allowedPaths && !allowedPaths[0].endsWith('end_line');
    assert.deepEqual(packet.evidence, [ev, allowed ? exact : ev]);
    assert.deepEqual(canonicalizeCandidate(packet, sources, null, options), []);
  }
  const packet = { evidence: [{...ev}] };
  canonicalizeCandidate(packet, sources);
  assert.deepEqual(packet.evidence[0], exact);
  assert.deepEqual(validateEvidence(packet.evidence[0], sources, 'test'), []);
});

test('the range may include an unquoted heading, but the quote must keep every row', () => {
  const packet = { evidence: [{...ev, quote: [a,b].join('\n')}] };
  canonicalizeCandidate(packet, sources);
  assert.deepEqual(packet.evidence[0], {...ev, quote: lines.slice(3,5).join('\n')});
  assert.deepEqual(validateEvidence(packet.evidence[0], sources, 'test'), []);
  const single = ['## Changed files (1)', lines[3], ''];
  const one = {...ev, start_line: 1, end_line: 2, quote: single[0] + '\n' + a};
  assert.equal(materializePackQuote(one, single).applied, false);
});

test('a cited heading requires exact counts, order, boundaries and generated modified rows', () => {
  for (const quote of [ev.quote + '\n', ev.quote.replace('Item','Other'), ev.quote.replace('+1','+2'),
    ev.quote.replace('21','22'), ev.quote.replace('(2)','(3)'), ev.quote.replace('\n','\r\n'),
    [title,b,a].join('\n'), ev.quote + ' [other]', ev.quote + ' [java]']) {
    assert.equal(materializePackQuote({...ev,quote}, lines).applied, false);
  }
  for (const [from,to] of [['(2)','(3)'],['M ','A '],['(+1 -5)','(changed)']]) {
    assert.equal(materializePackQuote({...ev,quote:ev.quote.replace(from,to)},
      lines.map(s => s.replace(from,to))).applied, false);
  }
  for (const change of [{kind:'code'}, {path:'other'}, {end_line:4,quote:title+'\n'+a}]) {
    assert.equal(materializePackQuote({...ev,...change}, lines).applied, false);
  }
  assert.equal(materializePackQuote(ev, lines.slice(0,5)).applied, false);
  assert.equal(materializePackQuote(ev, [...lines.slice(0,5),lines[3],'']).applied, false);
});
