'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyRisk, extractRequirements } = require('../src/lib/requirements');
const { checkMissingDimensions } = require('../src/lib/spec');

test('one AC can require money, permission and deletion checks together', async () => {
  const text = 'Require permission to refund and delete invoice';
  const req = await extractRequirements({ ticket:'ARW-1', blocks:[{name:'ticket',text:'AC\n- '+text}] });
  assert.equal(req.items[0].risk, 'money');
  assert.deepEqual(req.items[0].risk_dimensions.map(x=>x.domain), ['money','security','data']);
  for (const x of req.items[0].risk_dimensions) assert.ok(text.includes(x.evidence));
  assert.deepEqual([...new Set(checkMissingDimensions({},req).map(x=>x.domain))], ['money','security','data']);
});

test('notes and another AC cannot answer a missing ownership rule', () => {
  const first = {id:'AC1',given:'Require permission to view record',risk:'security'};
  const other = {id:'AC2',given:'Only the owner can view the record',risk:'security'};
  const missing = checkMissingDimensions({notes:'TODO: tenant'}, {items:[first,other]});
  assert.ok(missing.some(x=>x.ac==='AC1' && x.dimension==='ownership'));
});

test('TODO in notes cannot close any of the original three money gaps', () => {
  const req = {items:[{id:'AC1',given:'Require permission to refund and delete invoice',risk:'money'}]};
  const gaps = checkMissingDimensions({notes:'TODO: currency rounding retry'},req);
  for (const key of ['currency','rounding','idempotency']) assert.ok(gaps.some(x=>x.dimension===key));
});

test('classify complete terms and ownership', () => {
  assert.equal(classifyRisk('Display author biography'),'normal');
  assert.equal(classifyRisk('Show feedback'),'normal');
  assert.equal(classifyRisk('Only the owner can view'),'security');
});
