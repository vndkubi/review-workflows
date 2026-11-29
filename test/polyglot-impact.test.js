'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { parsePatch } = require('../src/lib/patch');
const { analyzeImpact, renderImpact, indexFile } = require('../src/lib/impact');
const { testImpact } = require('../src/lib/static-evidence');

function initAndChange(baseFiles, headFiles) {
  const dir = tmpDir('arw-poly-imp-');
  sh(dir, ['init', '-b', 'main']);
  for (const [p, t] of Object.entries(baseFiles)) write(dir, p, t);
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');
  for (const [p, t] of Object.entries(headFiles)) write(dir, p, t);
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-m', 'head']);
  const head = git.revParse(dir, 'HEAD');
  const parsed = parsePatch(git.diffPatch(dir, base, head));
  return { dir, base, head, parsed };
}

test('impact indexes Java fields, enum constants, and records and finds their reference sites', () => {
  const { dir, base, parsed } = initAndChange(
    {
      'src/Status.java': 'package demo;\npublic enum Status {\n  PENDING,\n  APPROVED\n}\n',
      'src/Config.java': 'package demo;\npublic class Config {\n  public static final int MAX_RETRY = 3;\n}\n',
      'src/OrderDto.java': 'package demo;\npublic record OrderDto(String id, int amount) {}\n',
      'src/Use.java': 'package demo;\npublic class Use {\n  void check(OrderDto dto) {\n    if (dto.amount() > Config.MAX_RETRY) {\n      Status s = Status.PENDING;\n    }\n  }\n}\n',
    },
    {
      'src/Status.java': 'package demo;\npublic enum Status {\n  PENDING,\n  APPROVED,\n  CANCELLED\n}\n',
      'src/Config.java': 'package demo;\npublic class Config {\n  public static final int MAX_RETRY = 5;\n}\n',
      'src/OrderDto.java': 'package demo;\npublic record OrderDto(String id, long amount) {}\n',
    },
  );

  const idxEnum = indexFile('src/Status.java', 'package demo;\npublic enum Status {\n  PENDING,\n  APPROVED,\n  CANCELLED\n}\n');
  assert.ok(idxEnum.fields.some((f) => f.kind === 'enum_const' && f.name === 'PENDING' && f.owner === 'Status'));
  const idxCfg = indexFile('src/Config.java', 'package demo;\npublic class Config {\n  public static final int MAX_RETRY = 5;\n}\n');
  assert.ok(idxCfg.fields.some((f) => f.kind === 'field' && f.name === 'MAX_RETRY' && f.owner === 'Config'));
  const idxRec = indexFile('src/OrderDto.java', 'package demo;\npublic record OrderDto(String id, long amount) {}\n');
  assert.ok(idxRec.methods.some((m) => m.name === 'amount' && m.owner === 'OrderDto'));

  const res = analyzeImpact({ cwd: dir, base, parsed });
  assert.ok(res.changed.some((c) => c.symbol === 'Config.MAX_RETRY'), 'changed field Config.MAX_RETRY should be tracked');
  assert.ok(res.edges.some((e) => e.from.path === 'src/Use.java' && e.to.symbol === 'Config.MAX_RETRY'), 'reference to Config.MAX_RETRY should be found');
  assert.ok(res.edges.some((e) => e.from.path === 'src/Use.java' && e.to.symbol === 'OrderDto.amount'), 'call to record accessor amount() should be found');
});

test('polyglot Tier 0 impact works for TypeScript, Go, Kotlin, Swift, and Rust + Engine Tier Tags + testImpact', () => {
  const { dir, base, head, parsed } = initAndChange(
    {
      'web/src/calc.ts': 'export function calcTax(price: number): number {\n  return price * 0.1;\n}\n',
      'web/src/checkout.ts': 'import { calcTax } from "./calc";\nexport function total(p: number) {\n  return p + calcTax(p);\n}\n',
      'web/src/calc.test.ts': 'import { calcTax } from "./calc";\ntest("tax", () => calcTax(10));\n',
      'svc/billing.go': 'package billing\n\nfunc ComputeFee(n int) int {\n  return n + 1\n}\n',
      'svc/handler.go': 'package billing\n\nfunc Handle(n int) int {\n  return ComputeFee(n)\n}\n',
      'svc/billing_test.go': 'package billing\n\nfunc TestComputeFee() {\n  ComputeFee(2)\n}\n',
      'kt/Money.kt': 'package kt\nclass Money {\n  fun roundUp(v: Int): Int {\n    return v\n  }\n}\n',
      'kt/MoneyUse.kt': 'package kt\nfun run(m: Money) {\n  m.roundUp(5)\n}\n',
      'kt/MoneyTest.kt': 'package kt\nclass MoneyTest { fun t() { Money().roundUp(1) } }\n',
      'ios/Price.swift': 'struct Price {\n  func formatAmount(_ v: Int) -> String {\n    return "\\(v)"\n  }\n}\n',
      'ios/Cart.swift': 'func show(p: Price) {\n  p.formatAmount(10)\n}\n',
      'ios/PriceTests.swift': 'func testFormat() { Price().formatAmount(1) }\n',
      'core/lib.rs': 'pub fn hash_key(x: u32) -> u32 {\n  x + 1\n}\n\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn it_works() { super::hash_key(1); }\n}\n',
      'core/caller.rs': 'use crate::lib::hash_key;\npub fn run() -> u32 {\n  hash_key(42)\n}\n',
    },
    {
      'web/src/calc.ts': 'export function calcTax(price: number): number {\n  return price * 0.15;\n}\n',
      'svc/billing.go': 'package billing\n\nfunc ComputeFee(n int) int {\n  return n + 2\n}\n',
      'kt/Money.kt': 'package kt\nclass Money {\n  fun roundUp(v: Int): Int {\n    return v + 1\n  }\n}\n',
      'ios/Price.swift': 'struct Price {\n  func formatAmount(_ v: Int) -> String {\n    return "$\\(v)"\n  }\n}\n',
      'core/lib.rs': 'pub fn hash_key(x: u32) -> u32 {\n  x + 2\n}\n\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn it_works() { super::hash_key(1); }\n}\n',
    },
  );

  const res = analyzeImpact({ cwd: dir, base, parsed });
  assert.ok(res.edges.some((e) => e.from.path === 'web/src/checkout.ts' && e.to.symbol === 'calcTax'), 'TS caller missing');
  assert.ok(res.edges.some((e) => e.from.path === 'svc/handler.go' && e.to.symbol === 'ComputeFee'), 'Go caller missing');
  assert.ok(res.edges.some((e) => e.from.path === 'kt/MoneyUse.kt' && e.to.symbol === 'Money.roundUp'), 'Kotlin caller missing');
  assert.ok(res.edges.some((e) => e.from.path === 'ios/Cart.swift' && e.to.symbol === 'Price.formatAmount'), 'Swift caller missing');
  assert.ok(res.edges.some((e) => e.from.path === 'core/caller.rs' && e.to.symbol === 'hash_key'), 'Rust caller missing');

  // Engine Tier Tags must be populated per language.
  assert.ok(res.tiers);
  assert.ok(['T0', 'T1'].includes(res.tiers.typescript));
  assert.ok(['T0', 'T1'].includes(res.tiers.go));
  assert.ok(['T0', 'T1'].includes(res.tiers.kotlin));
  assert.ok(['T0', 'T1'].includes(res.tiers.swift));
  assert.ok(['T0', 'T1'].includes(res.tiers.rust));
  const rendered = renderImpact(res);
  assert.match(rendered, /typescript\[T[01]\]/);

  // Polyglot testImpact detects paired tests + inline Rust #[cfg(test)].
  const ti = testImpact({
    checkout: dir,
    head,
    changed: ['web/src/calc.ts', 'svc/billing.go', 'kt/Money.kt', 'ios/Price.swift', 'core/lib.rs'],
    impact: res,
  });
  const bySrc = new Map(ti.sources.map((s) => [s.source, s.tests.map((t) => t.path)]));
  assert.ok(bySrc.get('web/src/calc.ts').includes('web/src/calc.test.ts'));
  assert.ok(bySrc.get('svc/billing.go').includes('svc/billing_test.go'));
  assert.ok(bySrc.get('kt/Money.kt').includes('kt/MoneyTest.kt'));
  assert.ok(bySrc.get('ios/Price.swift').includes('ios/PriceTests.swift'));
  assert.ok(bySrc.get('core/lib.rs').includes('core/lib.rs'));
});

test('impact respects related repo role (skips upstream for caller search, scans downstream with resolved_refs)', () => {
  const main = initAndChange(
    { 'src/Api.java': 'package api;\npublic class Api { public int compute() { return 1; } }\n' },
    { 'src/Api.java': 'package api;\npublic class Api { public int compute() { return 2; } }\n' },
  );
  const downstream = tmpDir('arw-rel-down-');
  sh(downstream, ['init', '-b', 'main']);
  write(downstream, 'src/Client.java', 'package cli;\nimport api.Api;\nclass Client { int go(Api a) { return a.compute(); } }\n');
  sh(downstream, ['add', '.']);
  sh(downstream, ['commit', '-m', 'init']);
  const downSha = git.revParse(downstream, 'HEAD');

  const upstream = tmpDir('arw-rel-up-');
  sh(upstream, ['init', '-b', 'main']);
  write(upstream, 'src/Base.java', 'package api;\nclass Base { int compute() { return 0; } }\n');
  sh(upstream, ['add', '.']);
  sh(upstream, ['commit', '-m', 'init']);
  const upSha = git.revParse(upstream, 'HEAD');

  const res = analyzeImpact({
    cwd: main.dir,
    base: main.base,
    parsed: main.parsed,
    related: [
      { name: 'acme/client', dir: downstream, sha: downSha, role: 'downstream', resolved_refs: ['main'] },
      { name: 'acme/shared-lib', dir: upstream, sha: upSha, role: 'upstream', resolved_refs: ['v1.2.0'] },
    ],
  });

  assert.ok(res.edges.some((e) => e.repo === 'acme/client' && e.from.path === 'src/Client.java'), 'downstream caller must be found');
  assert.ok(!res.edges.some((e) => e.repo === 'acme/shared-lib'), 'upstream repo must not be scanned as downstream caller');
  assert.ok(res.related.some((r) => r.name === 'acme/client' && r.role === 'downstream'));
  assert.ok(res.related.some((r) => r.name === 'acme/shared-lib' && r.role === 'upstream' && r.skipped_reason === 'upstream'));
  const md = renderImpact(res);
  assert.match(md, /acme\/client/);
});
