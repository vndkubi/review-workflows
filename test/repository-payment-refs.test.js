'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {lineTable} = require('../src/lib/repository-evidence');
const {redactSecrets} = require('../src/lib/guard');

test('generated line IDs cannot turn a clean source block into a payment field', () => {
  // The original ID at line 282 ended in "-cvC". Before a quoted call it
  // looked like a CVC field and the whole repository job stopped at dispatch.
  const job = {unit:'U1',sha:'a'.repeat(40),ranges:[
    {id:'R1',path:'file.js',start:1,end:500,lines:Array(500).fill('act();')},
  ]};
  const table = () => lineTable(job,'trial-486','b'.repeat(64));
  const {wire,byRef} = table();
  const block = JSON.stringify(wire.ranges);
  assert.equal(redactSecrets(block).redactions.length,0);
  assert.deepEqual(table().wire,wire);
  assert.equal(byRef.size,500);
  for (const [ref] of wire.ranges[0].lines) assert.match(ref,/^[A-Za-z0-9_]{12}$/);
  assert.equal(byRef.get(wire.ranges[0].lines[281][0]).line,282);
  const marker = 'SYNTHETIC_PAYMENT_VALUE';
  job.ranges[0].lines[281] = 'cvc: "' + marker + '"';
  assert.ok(!redactSecrets(JSON.stringify(table().wire.ranges)).text.includes(marker));
  job.ranges[0].omitted = [282];
  assert.deepEqual(table().wire.ranges[0].lines[281],['','']);
});
