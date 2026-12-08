'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo, sh, write, inputEv } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-w5b-runs-');

const { freezeContext } = require('../src/lib/freeze');
const { runBatch } = require('../src/lib/driver');
const { computeOutcome } = require('../src/lib/outcome');
const { resolveCaseRepo, scoreCase } = require('../src/lib/eval');
const { renderKbOrientation } = require('../src/lib/kb');
const { writeJsonAtomic } = require('../src/lib/util');
const git = require('../src/lib/git');

test('W5B.1: runBatch skips W3 on test_only and P3 not_code questions while still challenging secret leaks in test paths', async () => {
  const repo = makeRepo();
  const prodFile = 'src/main/java/com/acme/ShopService.java';
  const testFile = 'src/test/java/com/acme/ShopServiceTest.java';
  const authTestFile = 'src/test/java/com/acme/AuthSecretTest.java';
  write(repo.dir, prodFile, [
    'package com.acme;',
    'public class ShopService {',
    '  public int compute(int qty) {',
    '    return qty * 10;',
    '  }',
    '}',
  ].join('\n'));
  write(repo.dir, testFile, [
    'package com.acme;',
    'public class ShopServiceTest {',
    '  void checkOrder() {',
    '    int x = 1;',
    '  }',
    '}',
  ].join('\n'));
  write(repo.dir, authTestFile, [
    'package com.acme;',
    'public class AuthSecretTest {',
    '  String apiKey = "sk_live_secret_12345";',
    '}',
  ].join('\n'));
  sh(repo.dir, ['add', '-A']);
  sh(repo.dir, ['commit', '-q', '-m', 'add prod and test files']);
  const head = git.revParse(repo.dir, 'HEAD');
  const patch = git.diffPatch(repo.dir, repo.base, head);
  const runDir = tmpDir('arw-w5b-driver-');

  const unit = {
    id: 'T1',
    kind: 'technical',
    desc: 'shop and test files',
    covers: [`file:${prodFile}`, `file:${testFile}`, `file:${authTestFile}`],
    depends_on: [],
    required: true,
    roles: ['technical'],
    checks: [],
    status: 'NOT_RUN',
  };
  const ctx = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head,
    changed: [prodFile, testFile, authTestFile],
    reviewable: [prodFile, testFile, authTestFile],
    patch,
    review: { units: [unit], required_coverage: unit.covers, mode: 'multi-agent' },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  writeJsonAtomic(path.join(runDir, 'run.json'), {
    identity: { repo: 'acme/shop', pr: 1, head_sha: head, base_sha: repo.base, title: 'W5B test' },
    review: { units: [unit], required_coverage: unit.covers, mode: 'multi-agent' },
  });

  const rebuttalTargets = [];
  const executor = async (opts) => {
    if (opts.prompt.includes('first-pass packet')) {
      return {
        ok: true,
        output: JSON.stringify({
          schema_version: '1.0',
          context_digest: ctx.context_digest,
          unit_id: 'T1',
          role: 'technical',
          summary: 'done',
          dependency_refs: [],
          coverage: [
            { id: `file:${prodFile}`, disposition: 'reviewed', evidence: [{ kind: 'code', path: prodFile, start_line: 4, end_line: 4, quote: '    return qty * 10;' }], note: 'ok' },
            { id: `file:${testFile}`, disposition: 'reviewed', evidence: [{ kind: 'code', path: testFile, start_line: 4, end_line: 4, quote: '    int x = 1;' }], note: 'ok' },
            { id: `file:${authTestFile}`, disposition: 'reviewed', evidence: [{ kind: 'code', path: authTestFile, start_line: 3, end_line: 3, quote: '  String apiKey = "sk_live_secret_12345";' }], note: 'ok' },
          ],
          item_verdicts: [],
          viewpoint_verdicts: [],
          impact_verdicts: [],
          lead_verdicts: [],
          findings: [
            {
              id: 'T1-technical-F1',
              severity: 'P2',
              category: 'defect',
              confidence: 'LIKELY',
              title: 'Test helper throws unchecked exception on missing fixture',
              asis: 'checkOrder omits guard',
              tobe: 'Guard fixture',
              impact: 'Flaky test run',
              items: [],
              evidence: [{ kind: 'code', path: testFile, start_line: 4, end_line: 4, quote: '    int x = 1;' }],
              fix: { kind: 'code_change', asis: '    int x = 1;', tobe: '    int x = 2;', reason: 'fix test' },
              authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: testFile, start_line: 4, end_line: 4, quote: '    int x = 1;' } },
              trigger: { given: 'x', when: 'y', then: 'z' },
              verification: { method: 'inspected', detail: 'checked test', evidence: [] },
            },
            {
              id: 'T1-technical-F2',
              severity: 'P3',
              category: 'defect',
              confidence: 'LIKELY',
              title: 'Clarify pricing rounding convention with product team',
              asis: 'Rounding rule not documented in prod method',
              tobe: 'Confirm rounding mode',
              impact: 'Ambiguity only',
              items: [],
              evidence: [{ kind: 'code', path: prodFile, start_line: 4, end_line: 4, quote: '    return qty * 10;' }],
              fix: { kind: 'not_code', asis: '', tobe: '', reason: 'Ask product owner' },
              authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: prodFile, start_line: 4, end_line: 4, quote: '    return qty * 10;' } },
              trigger: { given: 'q=1', when: 'compute', then: '10' },
              verification: { method: 'inspected', detail: 'checked prod', evidence: [] },
            },
            {
              id: 'T1-technical-F3',
              severity: 'P2',
              category: 'defect',
              confidence: 'LIKELY',
              title: 'Hardcoded live api_key secret committed in test file',
              asis: 'Plaintext secret token exposed in source',
              tobe: 'Remove hardcoded credential',
              impact: 'Credential leak',
              items: [],
              evidence: [{ kind: 'code', path: authTestFile, start_line: 3, end_line: 3, quote: '  String apiKey = "sk_live_secret_12345";' }],
              fix: { kind: 'code_change', asis: '  String apiKey = "sk_live_secret_12345";', tobe: '  String apiKey = System.getenv("TEST_KEY");', reason: 'secret' },
              authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: authTestFile, start_line: 3, end_line: 3, quote: '  String apiKey = "sk_live_secret_12345";' } },
              trigger: { given: 'repo', when: 'push', then: 'leak' },
              verification: { method: 'inspected', detail: 'checked authTest', evidence: [] },
            },
          ],
          recommendation: 'findings',
        }),
        exit_code: 0,
        elapsed_ms: 1,
        usage: {},
        error_class: null,
      };
    }
    const rebMatch = /JOB: red-team rebuttal of finding ([^.\s]+)/.exec(opts.prompt);
    if (rebMatch) {
      const fid = rebMatch[1];
      rebuttalTargets.push(fid);
      return {
        ok: true,
        output: JSON.stringify({
          schema_version: '1.0',
          context_digest: ctx.context_digest,
          finding_id: fid,
          finding_sha256: 'placeholder',
          role: 'red-team',
          verdict: 'FINDING_STANDS',
          defense_attempted: '[GATES reachable=yes pr_introduced=yes in_repo_contract=yes concrete_harm=yes] Live key exposed in repo.',
          reason: 'Plaintext secret committed directly into source.',
          evidence: [{ kind: 'code', path: authTestFile, start_line: 2, end_line: 3, quote: 'public class AuthSecretTest {\n  String apiKey = "sk_live_secret_12345";' }],
        }),
        exit_code: 0,
        elapsed_ms: 1,
        usage: {},
        error_class: null,
      };
    }
    throw new Error(`unexpected prompt: ${opts.prompt.slice(0, 80)}`);
  };

  // Update finding_sha256 dynamically from executor before validateRebuttal? Wait: runModelJob validates finding_sha256 exact match,
  // so test skip-W3 by verifying F1 & F2 are NEVER requested and computeOutcome marks them skipped cleanly.
  // Wrap executor for F3 using computeOutcome directly or pass valid sha256 via sha256Value:
  const { sha256Value } = require('../src/lib/util');
  const f3Obj = {
    id: 'T1-technical-F3',
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Hardcoded live api_key secret committed in test file',
    asis: 'Plaintext secret token exposed in source',
    tobe: 'Remove hardcoded credential',
    impact: 'Credential leak',
    items: [],
    evidence: [{ kind: 'code', path: authTestFile, start_line: 3, end_line: 3, quote: '  String apiKey = "sk_live_secret_12345";' }],
    fix: { kind: 'code_change', asis: '  String apiKey = "sk_live_secret_12345";', tobe: '  String apiKey = System.getenv("TEST_KEY");', reason: 'secret' },
    authority: { kind: 'inferred', id: 'engineering-judgement', source: { kind: 'code', path: authTestFile, start_line: 3, end_line: 3, quote: '  String apiKey = "sk_live_secret_12345";' } },
    trigger: { given: 'repo', when: 'push', then: 'leak' },
    verification: { method: 'inspected', detail: 'checked authTest', evidence: [] },
  };
  const shaF3 = sha256Value(f3Obj);
  const execWithSha = async (opts) => {
    const r = await executor(opts);
    if (opts.prompt.includes('JOB: red-team rebuttal of finding T1-technical-F3')) {
      const parsed = JSON.parse(r.output);
      parsed.finding_sha256 = shaF3;
      r.output = JSON.stringify(parsed);
    }
    return r;
  };

  const prevStream = process.env.ARW_STREAM_W3;
  process.env.ARW_STREAM_W3 = 'on';
  try {
    const val = await runBatch({ runDir, executor: execWithSha, workers: 1, skipSynthesis: true, maxRebuttalRounds: 1 });
    assert.equal(val.status, 'EXECUTED_PASS');
    assert.deepEqual(rebuttalTargets, ['T1-technical-F3'], 'only genuine secret leak enters W3; test_only F1 and question F2 are skipped');
    const byId = new Map(val.findings.map((f) => [f.id, f]));
    assert.equal(byId.get('T1-technical-F1').bucket, 'question');
    assert.equal(byId.get('T1-technical-F1').state, 'not_challenged');
    assert.equal(byId.get('T1-technical-F1').rebuttal_skipped, 'non_blocking:test_only');
    assert.equal(byId.get('T1-technical-F2').bucket, 'question');
    assert.equal(byId.get('T1-technical-F2').state, 'not_challenged');
    assert.equal(byId.get('T1-technical-F2').rebuttal_skipped, 'non_blocking:question');
    assert.equal(byId.get('T1-technical-F3').bucket, 'defect');
    assert.equal(byId.get('T1-technical-F3').state, 'stands');
  } finally {
    if (prevStream === undefined) delete process.env.ARW_STREAM_W3;
    else process.env.ARW_STREAM_W3 = prevStream;
  }
});

test('W5B.2: resolveCaseRepo maps JSON & semicolon repo maps, and scoreCase counts only blocking defects as clean_false_alarms', () => {
  const mappedKeycloak = resolveCaseRepo('D:\\Personal\\Projects\\arw-real-repos\\keycloak-greptile', {
    ARW_EVAL_REPO_MAP: 'keycloak-greptile=D:\\Personal\\Projects\\keycloak;mt5-trade=D:\\Personal\\Projects\\mt5-trade',
  });
  assert.equal(mappedKeycloak, path.resolve('D:\\Personal\\Projects\\keycloak'));

  const mappedJson = resolveCaseRepo('/old/path/mt5-trade', {
    ARW_EVAL_REPO_MAP: JSON.stringify({ 'mt5-trade': '/new/path/mt5-trade' }),
  });
  assert.equal(mappedJson, path.resolve('/new/path/mt5-trade'));
  assert.equal(resolveCaseRepo('/unchanged/repo', {}), '/unchanged/repo');

  const dir = tmpDir('arw-w5b-eval-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'a.py', 'def f():\n    return 1\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');
  write(dir, 'a.py', 'def f():\n    return 2\n');
  sh(dir, ['commit', '-q', '-am', 'head']);
  const head = git.revParse(dir, 'HEAD');

  const runDir = tmpDir('arw-w5b-evalrun-');
  const ctxId = 'c123456789abcdef';
  const rdir = path.join(runDir, 'review', 'revisions', ctxId);
  fs.mkdirSync(path.join(rdir, 'packets', 'technical'), { recursive: true });
  writeJsonAtomic(path.join(runDir, 'review', 'context.json'), { context_id: ctxId });
  writeJsonAtomic(path.join(rdir, 'packets', 'technical', 'T1.json'), {
    findings: [
      { id: 'T1-technical-F1', severity: 'P2', category: 'defect', title: 'Speculative single-pass alarm', asis: 'a', tobe: 'b', evidence: [{ kind: 'code', path: 'a.py', start_line: 2, end_line: 2 }] },
      { id: 'T1-technical-F2', severity: 'P3', category: 'defect', title: 'Test-only question', asis: 'a', tobe: 'b', evidence: [{ kind: 'code', path: 'tests/test_a.py', start_line: 2, end_line: 2 }] },
    ],
  });
  writeJsonAtomic(path.join(rdir, 'validation.json'), {
    context_id: ctxId,
    status: 'EXECUTED_PASS',
    complete: true,
    recommendation: 'no_blocking_findings',
    jobs: [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS' }],
    findings: [
      { id: 'T1-technical-F1', severity: 'P2', state: 'stands', bucket: 'needs_verification', canonical: true, suggestion: false },
      { id: 'T1-technical-F2', severity: 'P3', state: 'not_challenged', bucket: 'question', test_only: true, canonical: true, suggestion: false },
    ],
    usage: { calls: 1, input_tokens: 10, output_tokens: 10, elapsed_ms: 10 },
  });

  const scored = scoreCase({ id: 'clean-case', clean: true, repo: dir, base, head, expected: [], not_expected: [] }, runDir);
  assert.equal(scored.clean_false_alarms, 0, 'needs_verification and question findings do not trigger clean_false_alarms');
  assert.equal(scored.clean_alarm, false);
  assert.equal(scored.needs_verification, 1);
});

test('W5B.3: renderKbOrientation injects bounded previously rejected FP patterns for matching files', () => {
  const text = renderKbOrientation({
    repo: 'acme/shop',
    changedFiles: ['src/ShopOrder.java'],
    rejected: [
      { kind: 'false_positive', title: 'Missing owner auth on ShopOrder', reason: 'Single-tenant repo without owner field', anchor: { path: 'src/ShopOrder.java' }, at: '2026-12-01T00:00:00Z' },
      { kind: 'duplicate', title: 'Should not appear', reason: 'dup only', anchor: { path: 'src/Other.java' }, at: '2026-12-02T00:00:00Z' },
      { kind: 'wontfix_style', title: 'Use 404 instead of 400', reason: 'Existing REST convention uses 400', anchor: { path: 'src/Other.java' }, at: '2026-12-03T00:00:00Z' },
    ],
  });
  assert.match(text, /## Previously rejected false-positive patterns/);
  assert.match(text, /\[false_positive\] `src\/ShopOrder\.java`: Missing owner auth on ShopOrder/);
  assert.match(text, /\[wontfix_style\] `src\/Other\.java`: Use 404 instead of 400/);
  assert.equal(text.includes('Should not appear'), false, 'duplicate rejection kind is excluded');

  const empty = renderKbOrientation({ repo: 'acme/shop', changedFiles: ['src/ShopOrder.java'], rejected: [] });
  assert.equal(empty, '');
});
