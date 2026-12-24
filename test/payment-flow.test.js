'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('generated FLOW IDs survive payment masking without exempting lookalike text', t => {
  const util = require('../src/lib/util');
  const original = util.sha256Value;
  let suffix;
  t.mock.method(util,'sha256Value',value => Array.isArray(value) && value[1]?.id === 'late'
    ? suffix.padEnd(64,'a') : original(value));
  const {attach} = require('../src/lib/consequences');
  const {paymentRequest} = require('../src/lib/payment-data');
  const send = prompt => paymentRequest({prompt}).prompt;
  const file = 'billing/fees.py';
  const scenario = {id:'late',family:'boundary',priority:'P2',paths:['billing/**'],
    refs:{change:{path:file,line:2}}};
  for (suffix of ['f042080511635e00','1'.repeat(16),'abcdef0123456789']) {
    const unit = {kind:'technical',covers:['file:'+file]};
    attach([unit],[{path:file}],{rules:[],scenarios:[scenario]},{head_sha:'fixture'});
    const id = unit.obligations[0].id;
    assert.equal(send(id),id);
    assert.equal(id.replace('_',''),'FLOW-late-'+suffix);
    if (suffix.startsWith('abcdef')) assert.equal(id,'FLOW-late-'+suffix);
    assert.equal(send(id+' cvv=000'),'[REDACTED:payment]');
  }
  assert.equal(send('FLOW-late-f042080511635e00'),'[REDACTED:payment]');
});
