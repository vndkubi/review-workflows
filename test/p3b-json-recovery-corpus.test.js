'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mode, recover } = require('../src/lib/json-recovery');
const completion = require('../src/lib/packet-completion');

test('P3B-0: json-recovery recovers 1..8 trailing closers cleanly and rejects unsafe or malformed inputs', () => {
  assert.equal(mode({}), 'off');
  assert.equal(mode({ ARW_JSON_RECOVERY: 'shadow' }), 'shadow');
  assert.equal(mode({ ARW_JSON_RECOVERY: 'on' }), 'on');
  assert.equal(mode({ ARW_JSON_RECOVERY: 'invalid' }), 'off');

  // Positive cases: 1 to 8 trailing closers (matching Phase 1D live rebuttal pattern)
  const validRebuttal = JSON.stringify({
    finding_id: 'T1-technical-F1',
    outcome: 'FINDING_STANDS',
    reasoning: 'Quote with } and ] inside string literal stays untouched',
    evidence: [{ kind: 'code', path: 'a.java', start_line: 10, end_line: 12, quote: 'if (x) { return a[0]; }' }],
  });
  for (let n = 1; n <= 8; n += 1) {
    const extra = '}'.repeat(n);
    const r = recover(validRebuttal + extra);
    assert.ok(r, `expected recovery for ${n} trailing closers`);
    assert.equal(r.removed_chars, n);
    assert.deepEqual(r.value, JSON.parse(validRebuttal));
  }

  // Positive: BOM + markdown json fence + trailing whitespace/newlines + mixed }] closers
  const fenced = '\uFEFF```json\n' + validRebuttal + ' } ]\n\n```';
  const rFenced = recover(fenced);
  assert.ok(rFenced);
  assert.equal(rFenced.removed_chars, 2);
  assert.deepEqual(rFenced.value, JSON.parse(validRebuttal));

  // Negative cases: MUST return null (never guess or fabricate)
  assert.equal(recover(validRebuttal), null, 'already valid JSON with 0 trailing closers must return null');
  assert.equal(recover(validRebuttal + '}'.repeat(9)), null, '>8 trailing closers must be rejected');
  assert.equal(recover(validRebuttal + '} extra prose'), null, 'trailing non-closer text must be rejected');
  assert.equal(recover(validRebuttal + ',{"b":1}}'), null, 'two JSON objects must be rejected');
  assert.equal(recover('{"a":1'), null, 'truncated JSON must be rejected');
  assert.equal(recover('[{"a":1}]]'), null, 'non-object root array must be rejected');
  assert.equal(recover('{"a":1,"a":2}}'), null, 'duplicate top-level key must be rejected');
  assert.equal(recover('{"nested":{"k":1,"k":2}}}'), null, 'duplicate nested key must be rejected');
  assert.equal(recover('{"a":[1,2]}}'.replace(']', '}')), null, 'mismatched bracket/brace inside object must be rejected');

  // Depth limit (>128 nested objects) rejected
  const deep = '{"a":'.repeat(130) + '1' + '}'.repeat(131);
  assert.equal(recover(deep), null, 'depth >= 128 must be rejected');

  // Prototype-pollution keys parsed structurally are blocked downstream by completion.safeKeys
  const proto = recover('{"__proto__":{"polluted":true}}}');
  assert.ok(proto);
  assert.equal(completion.safeKeys(proto.value), false, 'safeKeys must block __proto__ before acceptance');
});
