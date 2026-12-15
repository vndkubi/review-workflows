'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseChecklist } = require('../src/lib/project-policy');
const { selectChecks } = require('../src/lib/viewpoint-checks');
const { fixture } = require('./fixtures/reviewer-summary');
const { renderReport } = require('../src/lib/report');
const { sha256, sha256Value, writeJsonAtomic } = require('../src/lib/util');
const { planDigest } = require('../src/lib/freeze');

const rule = 'PRJ-ACCESS-1';
const sc = 'CK-SC-1';
const base = '- PRJ-ACCESS-1: Verify access.\n  - source: ADR-024\n  - paths: src/**\n';
const policy = base + '  - security: true\n';
const unit = (id = 'T1', checks = [sc]) => ({ id, checks });
const check = (verdict, unit_id = 'T1', viewpoint = sc) => ({ unit_id, viewpoint, verdict });
function ledger(checks, units = [unit()], rules = []) {
  const result = require('../src/lib/security-coverage').coverage({ units, checks, rules });
  if (result.rows) assert.equal(result.rows.length, Object.values(result.counts).reduce((n, x) => n + x, 0));
  return result;
}

// Create an isolated, digest-bound plan and optional project policy, never a live PR.
function reportFixture(t, { mode = 'shadow', text, verdict = 'pass', id = sc } = {}) {
  const x = fixture({ behavior: false, size: 0 });
  t.after(x.cleanup);
  const plan = { units: [unit('T1', [id])] };
  const body = { source: { head_sha: x.identity.head_sha }, inputs: [], execution: { assurance: mode }, plan_sha256: planDigest(plan) };
  const snapshot = 'inputs/policy-project-checklist.txt';
  if (text) body.inputs.push({ id:'policy-project-checklist', kind:'policy', snapshot, sha256:sha256(text) });
  const context_digest = sha256Value(body);
  const ref = { context_digest, context_id: context_digest.slice(0, 16) };
  const dir = path.join(x.runDir, 'review', 'revisions', ref.context_id);
  fs.cpSync(x.dir, dir, { recursive: true });
  writeJsonAtomic(path.join(x.runDir, 'review/context.json'), ref);
  writeJsonAtomic(path.join(dir, 'context.json'), { ...body, ...ref });
  writeJsonAtomic(path.join(dir, 'units.json'), plan);
  const policyFile = path.join(dir, snapshot);
  if (text) {
    fs.mkdirSync(path.dirname(policyFile), { recursive: true });
    fs.writeFileSync(policyFile, text);
  }
  const v = Object.assign(x.validation, ref, { checks: [check(verdict, 'T1', id)], assurance: {
    requirements: [], changes: [], obligations: [], escalation: [], gaps: [], workload: 'diff-only',
    security: { assessment: 'NOT_RUN', checks: 1 },
  } });
  return { v, dir, policyFile, render: () => renderReport(x.runDir, v, x.identity) };
}

test('SC01 complete means assigned checks answered, never total coverage', () => {
  const a = ledger([check('pass')]);
  assert.equal(a.status, 'COMPLETE');
  assert.equal(a.conclusive, 1);
  assert.equal(a.counts.pass, 1);
});
test('SC02 failure is conclusive and counted separately', () => {
  const a = ledger([check('fail')]);
  assert.equal(a.status, 'COMPLETE');
  assert.equal(a.counts.fail, 1);
  assert.equal(a.open, 0);
});
for (const [name, verdict] of [['SC03','cannot_determine'], ['SC04','not_answered']]) {
  test(name + ' unresolved ' + verdict, () => {
    const a = ledger([check(verdict)]);
    assert.equal(a.status, 'INCOMPLETE');
    assert.equal(a.open, 1);
    assert.equal(a.counts[verdict], 1);
    assert.equal(ledger([]).counts.not_answered, 1);
  });
}
test('SC05 all exemptions are explicit', t => {
  assert.match(reportFixture(t,{verdict:'not_applicable'}).render(), /No applicable security checks/);
});
test('SC06 no security assignment', () => {
  assert.equal(ledger([], [unit('T1',['CK-TS-1'])]).status, 'NOT_ASSESSED');
});
test('SC07 missing matrix or plan is unavailable', () => {
  const a = ledger(undefined);
  assert.equal(a.status, 'UNAVAILABLE');
  assert.equal(a.counts.unavailable, 1);
  assert.equal(ledger([], null).status, 'UNAVAILABLE');
  assert.equal(ledger([], [{id:'T1'}]).status, 'UNAVAILABLE');
});
test('SC08 classification uses the frozen project rule, with unchanged selection', t => {
  const {items,errors} = parseChecklist(policy);
  assert.deepEqual(errors, []);
  assert.equal(items[0].security, true);
  const projection = require('../src/lib/assurance').project({
    context: { inputs: [], source: { changed_files: [], head_sha: 'h', base_sha: 'b' } },
    graph: { nodes: [], revision: 'h', base: 'b' }, units: [unit('T1', [rule, sc])],
    rules: items, validation: { checks: [] }, findings: new Map(),
  });
  assert.equal(projection.security.checks, 2);
  assert.equal(projection.security.assessment, 'NOT_RUN');
  const select = rules => selectChecks([{path:'src/App.java',hunks:[{lines:[{type:'+',text:'changed'}]}]}], '', {projectRules:rules});
  assert.deepEqual(select(items), [rule]);
  assert.deepEqual(select(items), select(parseChecklist(base).items));
  const x = reportFixture(t, {text: policy, id: rule});
  assert.match(x.render(), /PRJ-ACCESS-1.*PASS/);
  fs.writeFileSync(x.policyFile, base);
  assert.match(x.render(), /Assigned security checks.*STALE/);
});
test('SC09 unknown project rules are distinct from explicit non-security', () => {
  const run = text => ledger([check('pass','T1',rule)], [unit('T1',[rule])], parseChecklist(text).items);
  assert.equal(run(base).unclassified.length, 1);
  assert.equal(run(base+'  - security: false\n').unclassified.length, 0);
  assert.equal(run(base+'  - security: false\n').rows.length, 0);
});
test('SC10 fail is visible without changing the decision or hiding open checks', t => {
  const x = reportFixture(t, {verdict:'fail'});
  x.v.recommendation = 'no_blocking_findings';
  const before = JSON.stringify(x.v);
  const md = x.render();
  assert.match(md, /no_blocking_findings/);
  assert.match(md, /Security failures.*1/);
  assert.equal(JSON.stringify(x.v), before);
  const packet = path.join(x.dir, 'packets/technical/T1.json');
  const data = JSON.parse(fs.readFileSync(packet));
  const row = () => x.render().split('## Security coverage')[1].split('\n').find(line => line.includes('| FAIL |'));
  assert.doesNotMatch(row(), /T1-technical-F1/);
  data.findings[0].authority = { kind: 'curated_viewpoint', id: sc };
  writeJsonAtomic(packet, data);
  assert.match(row(), /T1-technical-F1/);
  x.v.findings[0].state = 'withdrawn';
  assert.doesNotMatch(row(), /T1-technical-F1/);
});
test('SC11 failed review is never shown as complete assessment', t => {
  const x = reportFixture(t);
  Object.assign(x.v, {status:'EXECUTED_FAIL',complete:false});
  assert.match(x.render(), /Assigned security checks.*INCOMPLETE/);
});
test('SC12 plan or context mismatch invalidates coverage', t => {
  const x = reportFixture(t);
  writeJsonAtomic(path.join(x.dir, 'units.json'), {units:[]});
  assert.match(x.render(), /Assigned security checks.*STALE/);
  const y = reportFixture(t);
  y.v.drift = ['policy'];
  assert.match(y.render(), /STALE/);
});
test('SC13 independent assessment is separate and the detail is shown once', t => {
  const x = reportFixture(t,{mode:'review'});
  for (const status of ['NOT_RUN','INCONCLUSIVE','ENVIRONMENT_BLOCKED']) {
    x.v.assurance.security.assessment = status;
    const md = x.render();
    assert.equal(md.split('## Security coverage').length, 2);
    assert.match(md, new RegExp('Independent assessment.*'+status));
    assert.doesNotMatch(md, /security checks assigned\\. Independent assessment/);
  }
  delete x.v.assurance;
  assert.match(x.render(), /Independent assessment.*UNAVAILABLE/);
});
test('SC14 count assignments per unit and reject conflicting answers', () => {
  const a = ledger([check('pass'),check('fail','T2')],[unit(),unit('T2')]);
  assert.equal(a.rows.length, 2);
  assert.equal(a.counts.pass, 1);
  assert.equal(a.counts.fail, 1);
  const conflict = ledger([check('pass'),check('fail')]);
  assert.equal(conflict.status, 'INCONSISTENT');
  assert.equal(conflict.counts.inconsistent, 1);
  assert.equal(ledger([check('pass','T2')]).status,'INCONSISTENT');
});
test('SC15 no invented denominator, off remains opted out', t => {
  const md = reportFixture(t).render();
  assert.match(md,/Required coverage.*UNKNOWN/);
  assert.doesNotMatch(md,/100%/);
  assert.doesNotMatch(reportFixture(t,{mode:'off'}).render(), /## Security coverage/);
});
test('SC16 old rules parse unchanged, invalid and repeated metadata is rejected', () => {
  assert.deepEqual(parseChecklist(base).errors, []);
  for(const text of [policy+'  - security: false\n', base+'  - security: yes\n', base+'  - security:\n']) {
    assert.match(parseChecklist(text).errors.join(' '), /security/);
  }
});
