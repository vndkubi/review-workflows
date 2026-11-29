'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSpec, renderSpecMarkdown, checkMissingDimensions } = require('../src/lib/spec');
const { packetPrompt, specPrompt } = require('../src/lib/prompts');
const { freezeContext } = require('../src/lib/freeze');
const { makeRepo, tmpDir } = require('./helpers');
const git = require('../src/lib/git');

test('spec checkMissingDimensions flags missing money/security/data/async dimensions without breaking spec.clean', () => {
  const requirements = {
    items: [
      { id: 'AC1', kind: 'acceptance', given: 'a user pays via webhook retry', when: 'order total >= 100', then: 'charge 100', evidence: { source: 'ticket', quote: 'charge 100' }, risk: 'money' },
      { id: 'AC2', kind: 'acceptance', given: 'admin user calls delete', when: 'record exists', then: 'delete record', evidence: { source: 'ticket', quote: 'delete record' }, risk: 'security' },
    ],
  };
  const model = {
    schema_version: '1.0',
    ticket: 'ACME-99',
    features: [{
      id: 'F1',
      name: 'Charge',
      variables: [
        { id: 'eligible', description: 'is eligible', type: 'boolean', classes: [{ id: 'yes', label: 'yes', validity: 'valid', value: 'true' }, { id: 'no', label: 'no', validity: 'valid', value: 'false' }] },
      ],
      outcomes: [{ id: 'action', description: 'action' }],
      rules: [
        { id: 'R1', conditions: [{ variable: 'eligible', classes: ['yes'] }], results: [{ outcome: 'action', value: 'charge' }], acs: ['AC1'], label: 'CONFIRMED', source: { source: 'ticket', quote: 'charge 100' } },
        { id: 'R2', conditions: [{ variable: 'eligible', classes: ['no'] }], results: [{ outcome: 'action', value: 'skip' }], acs: ['AC1'], label: 'CONFIRMED', source: { source: 'ticket', quote: 'charge 100' } },
      ],
    }],
    other_acs: [{ ac: 'AC2', reason: 'authorization check' }],
    notes: '',
  };
  const { errors, spec } = buildSpec({ model, requirements, ticket: 'ACME-99', blocks: [{ name: 'ticket', text: 'charge 100 delete record' }] });
  assert.equal(errors, undefined);
  assert.equal(spec.clean, true, 'missing_dimensions must remain advisory and not break spec.clean');
  assert.ok(Array.isArray(spec.missing_dimensions));
  assert.ok(spec.missing_dimensions.some((d) => d.domain === 'money' && d.dimension === 'currency'));
  assert.ok(spec.missing_dimensions.some((d) => d.domain === 'money' && d.dimension === 'rounding'));
  assert.ok(spec.missing_dimensions.some((d) => d.domain === 'security'));
  assert.ok(spec.missing_dimensions.some((d) => d.domain === 'async'));

  const md = renderSpecMarkdown(spec);
  assert.match(md, /## Missing-dimension checklist/);
  assert.match(md, /money/);

  // specPrompt includes the 4-domain missing-dimension reminder.
  const prompt = specPrompt({ ticket: 'ACME-99', requirements, evidenceBlocks: [{ name: 'ticket', text: 'charge 100' }] });
  assert.match(prompt, /MISSING-DIMENSION CHECKLIST/);
});

test('packetPrompt injects Test-Implementation Collusion warning when unit touches both source and paired test', () => {
  const { dir, base, head } = makeRepo();
  const runDir = tmpDir('arw-collusion-');
  const patch = git.diffPatch(dir, base, head);
  const unit = {
    id: 'T1',
    kind: 'technical',
    desc: 'order + test',
    roles: ['technical'],
    covers: ['file:src/main/java/com/acme/OrderService.java', 'file:src/test/java/com/acme/OrderServiceTest.java'],
    depends_on: [],
    checks: ['CK-TS-4'],
    impacts: [],
    collusion_pairs: [{ source: 'src/main/java/com/acme/OrderService.java', test: 'src/test/java/com/acme/OrderServiceTest.java' }],
  };
  const context = freezeContext({
    runDir,
    checkout: dir,
    base,
    head,
    changed: git.changedFiles(dir, base, head),
    reviewable: ['src/main/java/com/acme/OrderService.java'],
    patch,
    review: { units: [unit], required_coverage: unit.covers },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  const prompt = packetPrompt(runDir, context, { type: 'packet', unit, role: 'technical', dependencyRefs: [], packetPaths: [] });
  assert.match(prompt, /TEST-IMPLEMENTATION COLLUSION CHECK/);
  assert.match(prompt, /OrderService\.java/);
  assert.match(prompt, /OrderServiceTest\.java/);
});
