'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { freezeContext } = require('../src/lib/freeze');
const { verifySuggestions, measure, languageOf } = require('../src/lib/refactor');

test('refactor.languageOf and measure handle polyglot brace languages and Python', () => {
  assert.equal(languageOf('web/app.ts'), 'c');
  assert.equal(languageOf('svc/main.go'), 'c');
  assert.equal(languageOf('core/lib.rs'), 'c');
  assert.equal(languageOf('app/jobs.py'), 'python');
  const m = measure('if (a) {\n  return 1;\n} else {\n  return 2;\n}\n', 'c');
  assert.equal(m.lines, 5);
  assert.equal(m.nesting, 1);
});

test('refactor verifySuggestions linter re-run gate rejects suggestions that introduce new linter hits', async () => {
  const repo = tmpDir('arw-ref-lint-');
  sh(repo, ['init', '-b', 'main']);
  write(repo, 'src/Helper.js', [
    'function getToken(flag) {',
    '  if (flag) {',
    '    const x = "safe";',
    '    return x;',
    '  }',
    '  return "none";',
    '}',
  ].join('\n') + '\n');
  sh(repo, ['add', '.']);
  sh(repo, ['commit', '-m', 'base']);
  const base = git.revParse(repo, 'HEAD');
  write(repo, 'src/Helper.js', [
    'function getToken(flag) {',
    '  if (flag) {',
    '    const x = "safe";',
    '    return x;',
    '  }',
    '  return "default";',
    '}',
  ].join('\n') + '\n');
  sh(repo, ['add', '.']);
  sh(repo, ['commit', '-m', 'head']);
  const head = git.revParse(repo, 'HEAD');

  const runDir = tmpDir('arw-ref-run-');
  const context = freezeContext({
    runDir,
    checkout: repo,
    base,
    head,
    changed: git.changedFiles(repo, base, head),
    reviewable: ['src/Helper.js'],
    patch: git.diffPatch(repo, base, head),
    review: { units: [], required_coverage: [] },
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });

  // Suggestion introduces a hardcoded secret literal (caught by built-in secrets scanner -> 1 new hit!).
  const badDoc = {
    suggestions: [{
      id: 'RF1',
      kind: 'simplify',
      title: 'inline return',
      reason: 'shorter',
      fix: {
        asis: '  if (flag) {\n    const x = "safe";\n    return x;\n  }',
        tobe: '  if (flag) return "ghp_1234567890abcdef1234567890abcdef1234";',
      },
    }],
  };
  const records = [{
    id: 'RF1',
    kind: 'simplify',
    status: 'CANDIDATE',
    span: { path: 'src/Helper.js', start: 2, end: 5 },
    metrics: { before: { lines: 4, nesting: 1, branches: 1 }, after: { lines: 1, nesting: 0, branches: 1 } },
  }];

  const res = await verifySuggestions({ runDir, context, doc: badDoc, records });
  const v = res.verdicts.get('RF1');
  assert.equal(v.status, 'BROKEN', `expected BROKEN from lint gate, got ${JSON.stringify(v)}`);
  assert.match(v.reason, /new .* hit/i);

  // Clean suggestion with 0 new hits stays UNVERIFIED (no unit test) with lint gate note.
  const goodDoc = {
    suggestions: [{
      id: 'RF1',
      kind: 'simplify',
      title: 'inline return',
      reason: 'shorter',
      fix: {
        asis: '  if (flag) {\n    const x = "safe";\n    return x;\n  }',
        tobe: '  if (flag) return "safe";',
      },
    }],
  };
  const resGood = await verifySuggestions({ runDir, context, doc: goodDoc, records });
  const vg = resGood.verdicts.get('RF1');
  assert.equal(vg.status, 'UNVERIFIED');
  assert.equal(vg.lint_gate, 'pass');

  // Opt-out via ARW_REFACTOR_LINT_GATE=off skips the lint gate.
  const prev = process.env.ARW_REFACTOR_LINT_GATE;
  process.env.ARW_REFACTOR_LINT_GATE = 'off';
  try {
    const resOff = await verifySuggestions({ runDir, context, doc: badDoc, records });
    assert.equal(resOff.verdicts.get('RF1').status, 'UNVERIFIED');
  } finally {
    if (prev === undefined) delete process.env.ARW_REFACTOR_LINT_GATE;
    else process.env.ARW_REFACTOR_LINT_GATE = prev;
  }
});
