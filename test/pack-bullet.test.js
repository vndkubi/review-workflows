'use strict';
// Seen in local Mindustry eval: the model formatted a frozen M row as a list item.
const test = require('node:test');
const assert = require('node:assert/strict');
const { canonicalizeCandidate, validateEvidence } = require('../src/lib/validate');
const { materializePackQuote } = require('../src/lib/evidence-materializer');
const row = 'M src/Item.java (+21 -22) [299 lines at head] [java]';
const title = '## Changed files (1)';
const lines = ['# Evidence pack', 'base: abc', 'head: def', '', title, row, '', '## Other', row];
const ev = { kind: 'input', path: 'evidence-pack', start_line: 6, end_line: 6, quote: '- ' + row };
const sources = { inputIds: () => ['evidence-pack'], input: () => lines };

test('a bullet on a frozen status row is removable without changing the claimed range', () => {
  for (const [start, end, prefix] of [[6,6,''],[5,7,''],[5,6,title+'\n'],[5,7,title+'\n']]) {
    const e = { ...ev, start_line: start, end_line: end, quote: prefix + ev.quote };
    assert.ok(validateEvidence(e, sources, 'test').length);
    const packet = { evidence: [e] };
    const changes = canonicalizeCandidate(packet, sources);
    assert.equal(e.quote, prefix + row);
    assert.equal(e.start_line, start);
    assert.equal(e.end_line, end);
    assert.deepEqual(validateEvidence(e, sources, 'test'), []);
    assert.match(changes.join(' '), /bullet/);
    assert.deepEqual(canonicalizeCandidate(packet, sources), []);
  }
});

test('no bullet recovery for altered content, other sources, misplaced headings or disallowed repairs', () => {
  for (const change of [{kind:'code'},{path:'other'},{start_line:9,end_line:9},{end_line:5},{start_line:4},
    {quote:'- '+ev.quote},{quote:title+'\n'+ev.quote},{quote:ev.quote+' '},{quote:ev.quote+'\r'},
    {quote:ev.quote.replace('Item','Other')},{quote:ev.quote.replace('21','20')},
    {quote:ev.quote.replace(' [java]','')},{quote:ev.quote.replace('M ','A ')}]) {
    assert.equal(materializePackQuote({...ev,...change},lines).applied,false);
  }
  for (const [index, value] of [[4,'## Other'],[4,'## Changed files (2)'],[6,'extra row']]) {
    const edited = lines.slice();
    edited[index] = value;
    assert.equal(materializePackQuote(ev,edited).applied,false);
  }
  const packet = { evidence:[{...ev}] };
  canonicalizeCandidate(packet,sources,null,{preserveEvidence:true,allowedPaths:['/coverage/0']});
  assert.deepEqual(packet.evidence[0],ev);
});

test('a scoped repair may normalize only its requested quote', () => {
  const packet = { evidence: [{...ev}, {...ev}] };
  const changes = canonicalizeCandidate(packet, sources, null, {
    preserveEvidence: true, allowedPaths: ['/evidence/1/quote']
  });
  assert.equal(changes.length, 1);
  assert.deepEqual(packet.evidence[0], ev);
  assert.deepEqual(packet.evidence[1], {...ev, quote: row});
  const locked = { evidence: [{...ev}] };
  canonicalizeCandidate(locked, sources, null, {preserveEvidence: true});
  assert.deepEqual(locked.evidence[0], ev);
});
