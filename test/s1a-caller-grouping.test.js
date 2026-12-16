'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write, makeRepo, impactVerdicts } = require('./helpers');
const git = require('../src/lib/git');
const { freezeContext } = require('../src/lib/freeze');
const impactChecks = require('../src/lib/impact-checks');
const { impactLine } = impactChecks;
const { packetPrompt } = require('../src/lib/prompts');
const { validatePacket, splitLines } = require('../src/lib/validate');

function makeCaller(overrides = {}) {
  const base = {
    id: 'C1',
    from: { path: 'src/Caller.java', line: 10, symbol: 'Caller.run' },
    to: { path: 'src/Target.java', symbol: 'Target.exec', start: 20 },
    confidence: 'ast',
  };
  return {
    ...base,
    ...overrides,
    from: { ...base.from, ...(overrides.from || {}) },
    to: overrides.to ? { ...overrides.to } : { ...base.to },
  };
}

function makeKeycloak37Callers() {
  const sizes = [1, 1, 1, 1, 3, 1, 5, 1, 1, 1, 1, 20];
  const groupDefs = [
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.canConfigure' }, confidence: 'ast' },
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.canManage', start: 65 }, confidence: 'ast' },
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.canView', start: 86 }, confidence: 'ast' },
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.canManageClientScopes' }, confidence: 'ast' },
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.hasPermission', start: 207 }, confidence: 'ast' },
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.hasGrantedPermission' }, confidence: 'ast' },
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.canView' }, confidence: 'ast-dispatch', via: 'ClientPermissionEvaluator' },
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.isPermissionsEnabled' }, confidence: 'ast-dispatch', via: 'ClientPermissionManagement' },
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.setPermissionsEnabled' }, confidence: 'ast-dispatch', via: 'ClientPermissionManagement' },
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.resource' }, confidence: 'ast-dispatch', via: 'ClientPermissionManagement' },
    { to: { path: 'services/ClientPermissionsV2.java', symbol: 'ClientPermissionsV2.getPermissions' }, confidence: 'ast-dispatch', via: 'ClientPermissionManagement' },
    { to: { path: 'services/MgmtPermissionsV2.java', symbol: 'MgmtPermissionsV2.clients' }, confidence: 'ast-dispatch', via: 'AdminPermissionEvaluator' },
  ];
  const callers = [];
  let cid = 4;
  for (let gi = 0; gi < groupDefs.length; gi++) {
    const def = groupDefs[gi];
    for (let k = 0; k < sizes[gi]; k++) {
      callers.push({
        id: `C${cid}`,
        from: { path: `services/Caller${gi}_${k}.java`, line: 40 + cid, symbol: `Caller${gi}.call${k}` },
        to: { ...def.to },
        confidence: def.confidence,
        ...(def.via ? { via: def.via } : {}),
      });
      cid++;
    }
  }
  return { callers, sizes };
}

test('T01: empty and single-group callers preserve the legacy rendering', () => {
  assert.equal(typeof impactChecks.groupImpacts, 'function');
  assert.equal(typeof impactChecks.renderImpactChecks, 'function');
  assert.deepEqual(impactChecks.groupImpacts([]), []);
  assert.equal(impactChecks.renderImpactChecks([]), '');

  const one = [makeCaller({ id: 'C1' })];
  assert.strictEqual(impactChecks.renderImpactChecks(one), `- ${impactLine(one[0])}`);
  assert.ok(!impactChecks.renderImpactChecks(one).includes('Group '));

  const sameGroup = [
    makeCaller({ id: 'C1', from: { path: 'src/A.java', line: 5, symbol: 'A.m1' } }),
    makeCaller({ id: 'C2', from: { path: 'src/B.java', line: 9, symbol: 'B.m2' }, note: 'via wrapper' }),
    makeCaller({ id: 'C3', from: { path: 'src/C.java', line: 12, symbol: 'C.m3' } }),
  ];
  assert.equal(impactChecks.groupImpacts(sameGroup).length, 1);
  assert.strictEqual(
    impactChecks.renderImpactChecks(sameGroup),
    sameGroup.map((c) => `- ${impactLine(c)}`).join('\n'),
  );
  assert.ok(!impactChecks.renderImpactChecks(sameGroup).includes('Group '));
});

test('T02: repo, target, overload, confidence, dispatch and mismatch isolate groups', () => {
  const base = makeCaller({ id: 'C1' });
  const variants = [
    base,
    makeCaller({ id: 'C2', repo: 'acme/bff' }),
    makeCaller({ id: 'C3', to: { path: 'src/Other.java', symbol: 'Target.exec', start: 20 } }),
    makeCaller({ id: 'C4', to: { path: 'src/Target.java', symbol: 'Target.other', start: 20 } }),
    makeCaller({ id: 'C5', to: { path: 'src/Target.java', symbol: 'Target.exec', start: 99 } }),
    makeCaller({ id: 'C6', to: { path: 'src/Target.java', symbol: 'Target.exec' } }),
    makeCaller({ id: 'C7', confidence: 'resolved' }),
    makeCaller({ id: 'C8', via: 'TargetInterface' }),
    makeCaller({ id: 'C9', mismatch: 'calls exec with 0 argument(s); declarations take 1' }),
    makeCaller({ id: 'C10', mismatch: 'calls exec with 3 argument(s); declarations take 1' }),
    // Same group as base: differs only in id, from, and note
    makeCaller({ id: 'C11', from: { path: 'src/AnotherCaller.java', line: 44, symbol: 'Another.go' }, note: 'caller-specific note' }),
  ];

  const groups = impactChecks.groupImpacts(variants);
  assert.equal(groups.length, 10);
  assert.deepEqual(groups[0].callers.map((c) => c.id), ['C1', 'C11']);
  for (let i = 1; i < groups.length; i++) {
    assert.equal(groups[i].callers.length, 1, `variant group ${i} must stay isolated`);
  }
});

test('T03: grouping preserves first-seen order, references and duplicate occurrences without mutation', () => {
  const a1 = Object.freeze({ ...makeCaller({ id: 'C9', to: { path: 'src/A.java', symbol: 'A.x', start: 10 } }) });
  const b1 = Object.freeze({ ...makeCaller({ id: 'C2', to: { path: 'src/B.java', symbol: 'B.y', start: 20 } }) });
  const a2 = Object.freeze({ ...makeCaller({ id: 'C7', to: { path: 'src/A.java', symbol: 'A.x', start: 10 } }) });
  const b2 = Object.freeze({ ...makeCaller({ id: 'C1', to: { path: 'src/B.java', symbol: 'B.y', start: 20 } }) });
  const input = Object.freeze([a1, b1, a2, b2, a1]);

  const g1 = impactChecks.groupImpacts(input);
  assert.equal(g1.length, 2);
  assert.deepEqual(g1[0].callers.map((c) => c.id), ['C9', 'C7', 'C9']);
  assert.deepEqual(g1[1].callers.map((c) => c.id), ['C2', 'C1']);
  assert.strictEqual(g1[0].callers[0], a1);
  assert.strictEqual(g1[0].callers[2], a1);
  assert.strictEqual(g1[1].callers[0], b1);

  const r1 = impactChecks.renderImpactChecks(input);
  const r2 = impactChecks.renderImpactChecks(input);
  assert.strictEqual(r1, r2);
  assert.deepEqual(
    [...r1.matchAll(/^- (C\d+) /gm)].map((m) => m[1]),
    ['C9', 'C7', 'C9', 'C2', 'C1'],
  );
});

test('T04: group headings preserve exact caller lines, notes and signature mismatches', () => {
  const callers = [
    makeCaller({ id: 'C1', to: { path: 'src/A.java', symbol: 'A.f', start: 12 }, confidence: 'ast', note: 'first note' }),
    makeCaller({ id: 'C2', from: { path: 'src/X.java', line: 22, symbol: 'X.g' }, to: { path: 'src/A.java', symbol: 'A.f', start: 12 }, confidence: 'ast', note: 'second note' }),
    makeCaller({ id: 'C3', to: { path: 'src/B.java', symbol: 'B.cfg' }, confidence: 'config', note: 'bean wiring' }),
    makeCaller({ id: 'C4', to: { path: 'src/C.java', symbol: 'C.run' }, confidence: 'ast-dispatch', via: 'Runner' }),
    makeCaller({ id: 'C5', to: { path: 'src/Form.java', symbol: 'Form.enabled' }, confidence: 'arity', mismatch: 'calls enabled with 0 argument(s); declarations take 1' }),
    makeCaller({ id: 'C6', to: { path: 'src/Form.java', symbol: 'Form.enabled' }, confidence: 'arity', mismatch: 'calls enabled with 2 argument(s); declarations take 1' }),
  ];

  const rendered = impactChecks.renderImpactChecks(callers);
  const lines = rendered.split('\n');
  const headings = lines.filter((l) => /^Group [1-9]\d* \([1-9]\d*\)(?: @\d+)?$/.test(l));
  assert.deepEqual(headings, [
    'Group 1 (2) @12',
    'Group 2 (1)',
    'Group 3 (1)',
    'Group 4 (1)',
    'Group 5 (1)',
  ]);

  const expected = callers.map((c) => `- ${impactLine(c)}`).sort();
  const actual = lines.filter((l) => l.startsWith('- C')).sort();
  assert.deepEqual(actual, expected);
  assert.equal(lines.length, headings.length + callers.length);
  assert.ok(rendered.includes('first note'));
  assert.ok(rendered.includes('second note'));
  assert.ok(rendered.includes('via Runner'));
  assert.ok(rendered.includes('SIGNATURE MISMATCH: calls enabled with 0 argument(s); declarations take 1'));
  assert.ok(rendered.includes('SIGNATURE MISMATCH: calls enabled with 2 argument(s); declarations take 1'));
});

test('T05: packetPrompt preserves impactVerdicts parsing and answering-role boundaries', (t) => {
  const repo = makeRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const runDir = tmpDir('arw-s1a-prompt-');
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const patch = git.diffPatch(repo.dir, repo.base, repo.head);
  const changed = ['src/main/java/com/acme/OrderService.java', 'billing/fees.py'];
  const ctx = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head: repo.head,
    changed,
    reviewable: changed,
    patch,
    review: { units: [] },
    inputs: [],
  });

  const c1 = makeCaller({
    id: 'C1',
    from: { path: 'src/main/java/com/acme/CheckoutController.java', line: 9, symbol: 'CheckoutController.quote' },
    to: { path: 'src/main/java/com/acme/OrderService.java', symbol: 'OrderService.discount', start: 7 },
    confidence: 'ast',
  });
  const c2 = makeCaller({
    id: 'C2',
    from: { path: 'src/main/java/com/acme/CheckoutController.java', line: 15, symbol: 'CheckoutController.preview' },
    to: { path: 'src/main/java/com/acme/OrderService.java', symbol: 'OrderService.discount', start: 7 },
    confidence: 'ast',
  });
  const c3 = makeCaller({
    id: 'C3',
    from: { path: 'billing/run.py', line: 5, symbol: 'run' },
    to: { path: 'billing/fees.py', symbol: 'late_fee' },
    confidence: 'resolved',
  });

  const unit = {
    id: 'B1',
    kind: 'business',
    desc: 'order pricing',
    covers: ['file:src/main/java/com/acme/OrderService.java', 'file:billing/fees.py'],
    depends_on: [],
    roles: ['business', 'technical'],
    checks: [],
    impacts: [c1, c2, c3],
  };

  const techPrompt = packetPrompt(runDir, ctx, { unit, role: 'technical', packetPaths: [] });
  assert.equal(techPrompt.split('IMPACT CHECKS (required)').length - 1, 1);
  assert.ok(techPrompt.includes('\n- "compatible":'));
  assert.ok(techPrompt.includes('Group 1 (2) @7'));
  assert.ok(techPrompt.includes('Group 2 (1)'));

  const seen = [];
  const parsed = impactVerdicts(techPrompt, (info) => {
    seen.push(info);
    return { caller: info.caller, verdict: 'cannot_determine', evidence: [], note: 'ok' };
  });
  assert.equal(parsed.length, 3);
  assert.deepEqual(seen, [
    { caller: 'C1', symbol: 'CheckoutController.quote', file: 'src/main/java/com/acme/CheckoutController.java', line: 9 },
    { caller: 'C2', symbol: 'CheckoutController.preview', file: 'src/main/java/com/acme/CheckoutController.java', line: 15 },
    { caller: 'C3', symbol: 'run', file: 'billing/run.py', line: 5 },
  ]);

  // Non-answering role (business on business+technical unit) and empty callers get impact_verdicts: []
  const bizPrompt = packetPrompt(runDir, ctx, { unit, role: 'business', packetPaths: [] });
  assert.ok(bizPrompt.includes('impact_verdicts: []'));
  assert.deepEqual(impactVerdicts(bizPrompt), []);

  const emptyPrompt = packetPrompt(runDir, ctx, { unit: { ...unit, impacts: [] }, role: 'technical', packetPaths: [] });
  assert.ok(emptyPrompt.includes('impact_verdicts: []'));
});

test('T06: related callers retain repository syntax and independent frozen excerpts', (t) => {
  const backend = makeRepo();
  t.after(() => fs.rmSync(backend.dir, { recursive: true, force: true }));
  const bffDir = tmpDir('arw-s1a-bff-');
  t.after(() => fs.rmSync(bffDir, { recursive: true, force: true }));
  sh(bffDir, ['init', '-q', '-b', 'main']);
  write(bffDir, 'src/QuoteClient.java', 'class QuoteClient {\n  void run() { orders.discount(true, total); }\n}\n');
  sh(bffDir, ['add', '-A']);
  sh(bffDir, ['commit', '-q', '-m', 'bff init']);
  const bffSha = git.revParse(bffDir, 'HEAD');

  const runDir = tmpDir('arw-s1a-rel-');
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const patch = git.diffPatch(backend.dir, backend.base, backend.head);
  const changed = ['src/main/java/com/acme/OrderService.java'];
  const ctx = freezeContext({
    runDir,
    checkout: backend.dir,
    base: backend.base,
    head: backend.head,
    changed,
    reviewable: changed,
    patch,
    review: { units: [] },
    inputs: [],
  });
  ctx.source.related = [
    { name: 'acme/bff', dir: bffDir, sha: bffSha, source_refs: true },
    { name: 'acme/unreadable', dir: path.join(bffDir, 'missing'), sha: '0'.repeat(40) },
  ];

  const cLocal = makeCaller({
    id: 'C1',
    from: { path: 'src/main/java/com/acme/CheckoutController.java', line: 9, symbol: 'CheckoutController.quote' },
    to: { path: 'src/main/java/com/acme/OrderService.java', symbol: 'OrderService.discount', start: 7 },
    confidence: 'ast',
  });
  const cBff = makeCaller({
    id: 'C2',
    repo: 'acme/bff',
    from: { path: 'src/QuoteClient.java', line: 2, symbol: 'QuoteClient.run' },
    to: { path: 'src/main/java/com/acme/OrderService.java', symbol: 'OrderService.discount', start: 7 },
    confidence: 'http',
  });
  const cMissing = makeCaller({
    id: 'C3',
    repo: 'acme/unreadable',
    from: { path: 'src/Missing.java', line: 4, symbol: 'Missing.call' },
    to: { path: 'src/main/java/com/acme/OrderService.java', symbol: 'OrderService.discount', start: 7 },
    confidence: 'http',
  });

  const unit = {
    id: 'T1',
    kind: 'technical',
    desc: 'multi-repo',
    covers: ['file:src/main/java/com/acme/OrderService.java'],
    depends_on: [],
    roles: ['technical'],
    checks: [],
    impacts: [cLocal, cBff, cMissing],
  };

  assert.equal(impactChecks.groupImpacts(unit.impacts).length, 3);
  const prompt = packetPrompt(runDir, ctx, { unit, role: 'technical', packetPaths: [] });
  assert.ok(prompt.includes(`- ${impactLine(cLocal)}`));
  assert.ok(prompt.includes(`- ${impactLine(cBff)}`));
  assert.ok(prompt.includes(`- ${impactLine(cMissing)}`));
  assert.ok(prompt.includes('at [acme/bff] src/QuoteClient.java:2 ->'));
  assert.ok(prompt.includes('CALLERS IN RELATED REPOSITORIES'));
  assert.ok(prompt.includes(`For this caller include source_ref_id in code evidence: ${bffSha}`));
  assert.ok(prompt.includes(`- C2 [acme/bff @ ${bffSha.slice(0, 12)}] src/QuoteClient.java`));
  assert.ok(prompt.includes('orders.discount(true, total)'));
  assert.ok(prompt.includes('- C3 [acme/unreadable] src/Missing.java: not readable at the frozen revision; answer "cannot_determine".'));

  // Helper parses local caller identically before/after grouping; exact rendered lines contain all 3 callers
  assert.deepEqual(impactVerdicts(prompt).map((v) => v.caller), ['C1']);
  const impactSection = prompt.split('IMPACT CHECKS (required)')[1].split('\n- "compatible"')[0];
  const renderedCallerLines = impactSection.split('\n').filter((l) => l.startsWith('- C'));
  assert.equal(renderedCallerLines.length, 3);
});

test('T07: 37 callers form 12 groups without losing any independently parseable caller', () => {
  const { callers, sizes } = makeKeycloak37Callers();
  const groups = impactChecks.groupImpacts(callers);
  assert.equal(groups.length, 12);
  assert.deepEqual(groups.map((g) => g.callers.length), sizes);
  assert.equal(groups.flatMap((g) => g.callers).length, 37);

  const rendered = impactChecks.renderImpactChecks(callers);
  const legacy = callers.map((c) => `- ${impactLine(c)}`).join('\n');
  assert.equal(rendered.length - legacy.length, 161, 'heading overhead for Keycloak T1 shape must be exactly 161 chars');

  const lines = rendered.split('\n');
  const headings = lines.filter((l) => /^Group [1-9]\d* \([1-9]\d*\)(?: @\d+)?$/.test(l));
  const callerLines = lines.filter((l) => l.startsWith('- C'));
  assert.equal(headings.length, 12);
  assert.equal(callerLines.length, 37);

  const syntheticPrompt = `IMPACT CHECKS (required): check all\n${rendered}\n- "compatible": ok`;
  const parsed = impactVerdicts(syntheticPrompt);
  assert.equal(parsed.length, 37);
  assert.equal(new Set(parsed.map((v) => v.caller)).size, 37);
  assert.deepEqual(parsed.map((v) => v.caller), callers.map((c) => c.id));
});

test('T08: 37 assigned callers require 37 independent verdicts after grouping', (t) => {
  const repo = makeRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const DIGEST = 'a'.repeat(64);
  const ORDER = 'src/main/java/com/acme/OrderService.java';
  const orderEv = { kind: 'code', path: ORDER, start_line: 9, end_line: 9, quote: 'if (member && total.compareTo(THRESHOLD) > 0) {' };
  const sources = {
    context: { context_digest: DIGEST },
    code: (file, rev) => {
      const text = git.showFile(repo.dir, rev === 'base' ? repo.base : repo.head, file);
      return text == null ? null : splitLines(text);
    },
    input: () => null,
    artifact: () => null,
    artifactSha: () => null,
    inputIds: () => [],
    policyText: () => '',
  };

  const { callers } = makeKeycloak37Callers();
  const groups = impactChecks.groupImpacts(callers);
  assert.equal(groups.length, 12);
  const unit = { id: 'T1', kind: 'technical', covers: [`file:${ORDER}`], depends_on: [], roles: ['technical'], checks: [], impacts: callers };

  const makePacket = (impact_verdicts) => ({
    schema_version: '1.0',
    context_digest: DIGEST,
    unit_id: 'T1',
    role: 'technical',
    summary: 's',
    dependency_refs: [],
    coverage: [{ id: `file:${ORDER}`, disposition: 'reviewed', evidence: [orderEv], note: 'n' }],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts,
    findings: [],
    recommendation: 'no_findings',
  });
  const check = (iv) => validatePacket(makePacket(iv), { sources, unit, role: 'technical', items: [], expectedDependencyRefs: [] });

  // 1) All 37 independent verdicts -> pass
  const all37 = callers.map((c) => ({ caller: c.id, verdict: 'cannot_determine', evidence: [], note: 'checked' }));
  assert.deepEqual(check(all37), []);

  // 2) Only 1 representative verdict per group (12/37) -> rejected with exactly 25 missing-verdict errors
  const only12 = groups.map((g) => ({ caller: g.callers[0].id, verdict: 'cannot_determine', evidence: [], note: 'group rep' }));
  const err12 = check(only12);
  const missing12 = err12.filter((e) => /impact_verdicts: missing a verdict for C\d+/.test(e));
  assert.equal(missing12.length, 25);

  // 3) Missing C40 -> rejected
  const errMissing40 = check(all37.slice(0, 36));
  assert.ok(errMissing40.some((e) => /missing a verdict for C40/.test(e)));

  // 4) Duplicate C4 replacing C40 -> rejected for both duplicate C4 and missing C40
  const dupC4 = [...all37.slice(0, 36), { ...all37[0] }];
  const errDup = check(dupC4);
  assert.ok(errDup.some((e) => /C4 appears 2 times/.test(e)));
  assert.ok(errDup.some((e) => /missing a verdict for C40/.test(e)));

  // 5) Unknown C999 replacing C40 -> rejected
  const unknown999 = [...all37.slice(0, 36), { caller: 'C999', verdict: 'cannot_determine', evidence: [], note: 'x' }];
  const err999 = check(unknown999);
  assert.ok(err999.some((e) => /C999 is not a caller assigned to unit T1/.test(e)));
  assert.ok(err999.some((e) => /missing a verdict for C40/.test(e)));

  // 6) Literal group heading "Group 1" submitted as caller id -> rejected by schema pattern
  const groupAsCaller = [...all37.slice(0, 36), { caller: 'Group 1', verdict: 'cannot_determine', evidence: [], note: 'x' }];
  const errGroup = check(groupAsCaller);
  assert.ok(errGroup.some((e) => e.includes('impact_verdicts[36].caller: must match')));
});

test('T09: context-recovery flattens grouped impact headings when heading overhead pushes prompt over budget (P2)', () => {
  const budget = require('../src/lib/context-budget');
  const recovery = require('../src/lib/context-recovery');
  const callers = [
    makeCaller({ id: 'C1', to: { path: 'src/A.java', symbol: 'A.f', start: 1 } }),
    makeCaller({ id: 'C2', to: { path: 'src/A.java', symbol: 'A.f', start: 2 } }),
    makeCaller({ id: 'C3', to: { path: 'src/A.java', symbol: 'A.f', start: 1 } }),
  ];
  const unit = { id: 'T1', impacts: callers };
  const grouped = impactChecks.renderImpactChecks(callers);
  const flat = callers.map((c) => `- ${impactLine(c)}`).join('\n');
  assert.ok(grouped.length > flat.length);

  // Place legacy prompt exactly at 30,000 bytes (10,000 estimated tokens) so grouped crosses into OVERSIZED
  const padLen = 30000 - Buffer.byteLength(flat, 'utf8') - 1;
  const prefix = 'x'.repeat(padLen) + '\n';
  const legacyPrompt = prefix + flat;
  const groupedPrompt = prefix + grouped;
  const options = {
    model: 'gpt-6-luna',
    config: {
      context_guard: 'enforce',
      semantic_delivery: 'inline',
      context_max_input_tokens: 10000,
      context_window_tokens: 0,
      context_output_reserve: 0,
      context_overhead_tokens: 0,
      context_safety_percent: 0,
    },
  };

  assert.equal(budget.measure(legacyPrompt, options).blocked, false);
  assert.equal(budget.measure(groupedPrompt, options).blocked, true);

  const recovered = recovery.prepare(groupedPrompt, unit, options);
  assert.ok(recovered, 'context-recovery must provide flat-impact fallback when headings cross budget');
  assert.equal(recovered.delivery, 'inline');
  assert.equal(recovered.impacts_flattened, true);
  assert.strictEqual(recovered.prompt, legacyPrompt);
  assert.equal(budget.measure(recovered.prompt, options).blocked, false);
});
