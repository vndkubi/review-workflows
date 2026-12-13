'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo, scriptedExecutor } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-spec-fresh-runs-');

const { advanceTicket, approvedTicketInputs } = require('../src/lib/ticket-pipeline');
const { gateState } = require('../src/lib/runs');

test('stale formal spec is never reused after requirements update in lightweight mode, and handoff.md is emitted', async () => {
  const dir = tmpDir('arw-ticket-src-');
  const fileV1 = path.join(dir, 'v1.md');
  fs.writeFileSync(
    fileV1,
    [
      '# Refund threshold v1',
      '## Acceptance Criteria',
      '- Members with total >= 1000000 get 10% discount.',
    ].join('\n'),
  );
  const fileV2 = path.join(dir, 'v2.md');
  fs.writeFileSync(
    fileV2,
    [
      '# Refund threshold v2',
      '## Acceptance Criteria',
      '- Members with total >= 2000000 get 15% discount.',
      '- Refunds require manager approval.',
    ].join('\n'),
  );

  const specModelV1 = {
    schema_version: '1.0',
    ticket: 'FRESH-1',
    features: [{
      id: 'F1',
      name: 'Member discount',
      nature: 'business',
      variables: [
        { id: 'total', description: 'total', type: 'integer', classes: [{ id: 'low', label: '<1000000', max: '1000000', max_inclusive: false, validity: 'valid' }, { id: 'high', label: '>=1000000', min: '1000000', min_inclusive: true, validity: 'valid' }] },
      ],
      outcomes: [{ id: 'rate', description: 'discount rate' }],
      rules: [
        { id: 'R1', conditions: [{ variable: 'total', classes: ['low'] }], results: [{ outcome: 'rate', value: '0%' }], acs: ['AC1'], label: 'INFERRED', source: { source: 'ticket', quote: '' } },
        { id: 'R2', conditions: [{ variable: 'total', classes: ['high'] }], results: [{ outcome: 'rate', value: '10%' }], acs: ['AC1'], label: 'CONFIRMED', source: { source: 'ticket', quote: 'Members with total >= 1000000 get 10% discount.' } },
      ],
    }],
    other_acs: [],
    notes: '',
  };

  let phase = 'v1';
  const exec = scriptedExecutor((prompt) => {
    if (prompt.startsWith('You audit')) return '{"missing":[],"invalid":[]}';
    if (prompt.startsWith('You model the business decisions')) return JSON.stringify(specModelV1);
    if (prompt.startsWith('You extract checkable requirement items')) {
      if (phase === 'v1') {
        return JSON.stringify({
          items: [{ id: 'AC1', kind: 'acceptance', given: 'member total >= 1000000', when: 'checkout', then: '10% discount', evidence: { source: 'ticket', quote: 'Members with total >= 1000000 get 10% discount.' }, risk: 'normal' }],
        });
      }
      return JSON.stringify({
        items: [
          { id: 'AC1', kind: 'acceptance', given: 'member total >= 2000000', when: 'checkout', then: '15% discount', evidence: { source: 'ticket', quote: 'Members with total >= 2000000 get 15% discount.' }, risk: 'normal' },
          { id: 'AC2', kind: 'acceptance', given: 'refund requested', when: 'submit', then: 'require manager approval', evidence: { source: 'ticket', quote: 'Refunds require manager approval.' }, risk: 'normal' },
        ],
      });
    }
    throw new Error(`unexpected prompt: ${prompt.slice(0, 80)}`);
  });

  // 1. Run v1 in formal mode and approve SPEC gate.
  const r1 = await advanceTicket({ key: 'FRESH-1', fromFile: fileV1, executor: exec, stopAtSpec: true, specMode: 'formal' });
  assert.equal(r1.state, 'AWAIT_GATE_SPEC');
  const { recordGate } = require('../src/lib/runs');
  recordGate(r1.dir, 'SPEC', 'approved', { by: 'lead', note: 'v1 ok' });
  assert.equal(approvedTicketInputs('FRESH-1').approved, true);

  // 2. Update requirements to v2 in lightweight mode.
  phase = 'v2';
  const prevMode = process.env.ARW_SPEC_MODE;
  process.env.ARW_SPEC_MODE = 'lightweight';
  try {
    const r2 = await advanceTicket({ key: 'FRESH-1', fromFile: fileV2, executor: exec, stopAtSpec: true });
    assert.equal(r2.state, 'LIGHTWEIGHT_READY');
    // Stale formal spec must NOT remain active or be treated as approved!
    const loaded = approvedTicketInputs('FRESH-1');
    assert.equal(loaded.approved, false, 'stale v1 spec must NOT count as approved for v2 requirements');
    assert.equal(loaded.specMode, 'lightweight');
    assert.equal(loaded.items.length, 2, 'must use v2 lightweight items, not v1 formal items');
    assert.match(loaded.items.map((i) => i.text).join('\n'), /2000000/);

    // handoff.md must exist with Req IDs and verification command.
    const brief=JSON.parse(fs.readFileSync(path.join(r2.dir,'implementation-handoff.json'),'utf8'));
    assert.equal(brief.implementation_authorized,false);
    assert.equal(brief.spec_digest,null);
    assert.equal(brief.readiness,'NEEDS_CLARIFICATION');
    assert.equal(brief.oracle.obligations.length,2);
    const handoffPath = path.join(r2.dir, 'handoff.md');
    assert.equal(fs.existsSync(handoffPath), true, 'handoff.md must be written in LIGHTWEIGHT_READY');
    const handoff = fs.readFileSync(handoffPath, 'utf8');
    assert.match(handoff, /Behavior implementation brief/i);
    assert.match(handoff, /I1/);
    assert.match(handoff, /review --local/);
  } finally {
    if (prevMode === undefined) delete process.env.ARW_SPEC_MODE;
    else process.env.ARW_SPEC_MODE = prevMode;
  }
});

test('ARW_AUTO_APPROVE_SPEC=1 is blocked when high-risk money/security ticket has missing_dimensions unless strict mode is off', async () => {
  const dir = tmpDir('arw-strict-dim-');
  const file = path.join(dir, 'money.md');
  fs.writeFileSync(file, '# Payment transfer\n- Debit source account when amount > 0.\n');

  const cleanModel = {
    schema_version: '1.0',
    ticket: 'MONEY-1',
    features: [{
      id: 'F1',
      name: 'Debit',
      nature: 'business',
      variables: [{ id: 'positive', description: 'amount > 0', type: 'boolean', classes: [{ id: 't', label: 'true', value: 'true', validity: 'valid' }, { id: 'f', label: 'false', value: 'false', validity: 'valid' }] }],
      outcomes: [{ id: 'res', description: 'result' }],
      rules: [
        { id: 'R1', conditions: [{ variable: 'positive', classes: ['t'] }], results: [{ outcome: 'res', value: 'debit' }], acs: ['AC1'], label: 'CONFIRMED', source: { source: 'ticket', quote: 'Debit source account when amount > 0.' } },
        { id: 'R2', conditions: [{ variable: 'positive', classes: ['f'] }], results: [{ outcome: 'res', value: 'reject' }], acs: ['AC1'], label: 'CONFIRMED', source: { source: 'ticket', quote: 'Debit source account when amount > 0.' } },
      ],
    }],
    other_acs: [],
    notes: '',
  };
  const exec = scriptedExecutor((prompt) => {
    if (prompt.startsWith('You audit')) return '{"missing":[],"invalid":[]}';
    if (prompt.startsWith('You extract checkable requirement items')) {
      return JSON.stringify({
        items: [{ id: 'AC1', kind: 'acceptance', given: 'amount > 0', when: 'transfer', then: 'debit source account', evidence: { source: 'ticket', quote: 'Debit source account when amount > 0.' }, risk: 'money' }],
      });
    }
    if (prompt.startsWith('You model the business decisions')) return JSON.stringify(cleanModel);
    throw new Error(`unexpected: ${prompt.slice(0, 60)}`);
  });

  const savedAuto = process.env.ARW_AUTO_APPROVE_SPEC;
  const savedStrict = process.env.ARW_STRICT_SPEC_DIMENSIONS;
  process.env.ARW_AUTO_APPROVE_SPEC = '1';
  delete process.env.ARW_STRICT_SPEC_DIMENSIONS;
  try {
    const res = await advanceTicket({ key: 'MONEY-1', fromFile: file, executor: exec, stopAtSpec: true, specMode: 'formal' });
    assert.equal(res.state, 'AWAIT_GATE_SPEC', 'high-risk missing dimensions must block auto-approval');
    assert.match(res.message, /missing dimension/i);
    assert.equal(gateState(res.dir, 'SPEC').decision, 'NOT_RECORDED');
  } finally {
    if (savedAuto === undefined) delete process.env.ARW_AUTO_APPROVE_SPEC;
    else process.env.ARW_AUTO_APPROVE_SPEC = savedAuto;
    if (savedStrict === undefined) delete process.env.ARW_STRICT_SPEC_DIMENSIONS;
    else process.env.ARW_STRICT_SPEC_DIMENSIONS = savedStrict;
  }
});
