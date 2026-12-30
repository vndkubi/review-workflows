'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { parsePatch } = require('../src/lib/patch');
const { analyzeImpact } = require('../src/lib/impact');
const { buildFlowSpines } = require('../src/lib/flow-spine');
const { screenPaths, readScreenPaths } = require('../src/web/screen-paths');

const files = {
  'Fee.ts': 'export function feeWeb(n: number) {\n return n + 1;\n}\n',
  'Cart.tsx': 'import { feeWeb } from "./Fee";\nexport function Cart() {\n function submit() {\n  return feeWeb(20);\n }\n return <button onClick={submit}>Buy</button>;\n}\n',
  'Fee.kt': 'package demo\nfun feeAndroid(n: Int): Int {\n return n + 1\n}\n',
  'Cart.kt': 'package demo\nimport androidx.compose.runtime.Composable\nimport androidx.compose.material3.Button\nfun checkout() {\n feeAndroid(20)\n}\n@Composable\nfun Cart() {\n Button(onClick = { checkout() }) { }\n}\n',
  'Fee.swift': 'func feeIOS(_ n: Int) -> Int {\n return n + 1\n}\n',
  'Cart.swift': 'import SwiftUI\nstruct CartView: View {\n func buy() {\n  _ = feeIOS(20)\n }\n var body: some View {\n  Button("Buy") { buy() }\n }\n}\n',
};

test('screen paths connect three buttons to the actual changed functions without modifying impact', () => {
  const cwd = tmpDir('arw-ui-paths-');
  sh(cwd, ['init', '-b', 'main']);
  for (const [path, text] of Object.entries(files)) write(cwd, path, text);
  sh(cwd, ['add', '.']);
  sh(cwd, ['commit', '-m', 'base']);
  const base = git.revParse(cwd, 'HEAD');
  for (const [path, text] of Object.entries(files)) if (path.startsWith('Fee')) write(cwd, path, text.replace('+ 1', '+ 2'));
  sh(cwd, ['commit', '-am', 'change fee']);
  const head = git.revParse(cwd, 'HEAD');
  const parsed = parsePatch(git.diffPatch(cwd, base, head));
  let indexes;
  const impact = analyzeImpact({ cwd, base, parsed, onIndexes: value => { indexes = value; } });
  const original = structuredClone(impact);
  assert.equal(buildFlowSpines({ cwd, base, head, parsed, indexes, impact }).entrypoints, 0);
  const inspect = read => screenPaths(impact, read).paths;
  const paths = inspect(path => git.showFile(cwd, head, path));
  assert.deepEqual(paths.map(x => [x.path, x.event, x.handler, x.line, x.target]).sort(), [
    ['Cart.kt', 9, 'checkout', 5, 'feeAndroid'],
    ['Cart.swift', 7, 'CartView.buy', 4, 'feeIOS'],
    ['Cart.tsx', 6, 'submit', 4, 'feeWeb'],
  ]);
  assert.deepEqual(impact, original);
  assert.deepEqual(inspect(() => null), []);
  assert.deepEqual(inspect(path => files[path].replace(/submit\}|checkout\(\) \}|buy\(\) \}/, 'other}')), []);
  assert.deepEqual(inspect(path => files[path].replace(/^.*(?:onClick|Button\("Buy").*$/gm, '// $&')), []);
  assert.deepEqual(inspect(path => files[path] + files[path]), []);
  const weak = { ...impact, edges: impact.edges.map(e => ({ ...e, confidence: 'name' })) };
  assert.deepEqual(screenPaths(weak, path => {
    assert.ok(weak.changed.some(c => c.path === path), 'no unresolved caller reads');
    return files[path];
  }).paths, []);
  assert.deepEqual(inspect(path => files[path].replace('onClick=', 'data-onClick=').replace('import SwiftUI', '').replace('@Composable', '')), []);
  assert.deepEqual(screenPaths({ ...impact, changed: impact.changed.concat(impact.changed) }, () => assert.fail('ambiguous')).paths, []);
  const runDir = tmpDir('arw-screen-snapshot-');
  const snapshot = { head, impact };
  const freeze = require('../src/lib/freeze');
  const context = freeze.freezeContext({
    runDir, checkout: cwd, base, head, changed: git.changedFiles(cwd, base, head),
    reviewable: parsed.map(f => f.path), patch: git.diffPatch(cwd, base, head),
    review: { units: [] }, inputs: [{ id: 'static', kind: 'evidence', content: JSON.stringify(snapshot) }],
  });
  write(cwd, 'Cart.kt', '// local changes are not the reviewed code');
  assert.deepEqual(readScreenPaths(runDir, snapshot), { paths, skipped: 0, head, context: context.context_id });
  assert.deepEqual(readScreenPaths(runDir, { head: base, impact }), { unavailable: true });
  const file = freeze.evidenceFile(runDir, context, 'static');
  require('node:fs').appendFileSync(file, ' ');
  assert.deepEqual(readScreenPaths(runDir, snapshot), { unavailable: true });
});

test('the edited handler itself can be reached without a downstream edge', () => {
  const inspect = (path, symbol, lines, source) => screenPaths({
    changed: [{ path, symbol, lines }], edges: [],
  }, () => source).paths;
  for (const [path, symbol, lines, event] of [
    ['Cart.tsx', 'submit', [3, 5], 6],
    ['Cart.kt', 'checkout', [4, 6], 9],
    ['Cart.swift', 'CartView.buy', [3, 5], 7],
  ]) {
    const [hit] = inspect(path, symbol, lines, files[path]);
    const framework = { 'Cart.tsx': 'React', 'Cart.kt': 'Compose', 'Cart.swift': 'SwiftUI' }[path];
    assert.deepEqual(hit, { framework, path, event, handler: symbol, line: lines[0], direct: true });
    assert.deepEqual(inspect(path, symbol, [1, 2], files[path]), []);
    assert.deepEqual(inspect(path, symbol, lines, files[path] + files[path]), []);
  }
  const nested = files['Cart.tsx'].replace(' return <button', ' function Inner(submit) {\n return <button') + '}';
  assert.deepEqual(inspect('Cart.tsx', 'submit', [3, 5], nested), []);
  const jsx = tag => inspect('Cart.tsx', 'submit', [3, 5], files['Cart.tsx'].replace('<button onClick={submit}>', tag));
  assert.equal(jsx('<Button onClick={submit}>')[0].component, true);
  for (const tag of ['<Button onClick={submit} {...props}>', '<Button onClick={submit} onClick={other}>',
    '<Button onClick={() => submit()}>', '<Button other={submit}>', '<ButtonGroup onClick={submit}>',
    '<Button onClick={submit}', '<Button onClick={props.submit}>']) assert.deepEqual(jsx(tag), []);
});
