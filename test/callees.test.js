'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { parsePatch } = require('../src/lib/patch');
const { indexFile } = require('../src/lib/impact');
const { buildCalleeCards, renderCalleeCards, readZipEntry } = require('../src/lib/callees');
const { refineWithCli } = require('../src/lib/ast-cli');
const { selectChecks } = require('../src/lib/viewpoint-checks');

// Minimal valid ZIP builder (deflate or store) using Node built-in zlib only.
function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, compBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compBuf.length;
  }
  const cdSize = centralParts.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

test('callees extracts compact contract cards from same repo, upstream repo, .d.ts, .proto, and ~/.m2 sources.jar', () => {
  const repo = tmpDir('arw-callee-main-');
  sh(repo, ['init', '-b', 'main']);
  write(repo, 'src/Helper.java', [
    'package demo;',
    'public class Helper {',
    '  /** Returns null when user has no wallet. */',
    '  public Integer fetchBalance(String userId) throws IllegalArgumentException {',
    '    if (userId == null) throw new IllegalArgumentException("missing");',
    '    return null;',
    '  }',
    '}',
  ].join('\n') + '\n');
  write(repo, 'src/types.d.ts', 'export declare function formatMoney(cents: number, currency: string): string;\n');
  write(repo, 'proto/order.proto', 'syntax = "proto3";\nmessage OrderEvent {\n  string order_id = 1;\n  int64 amount_cents = 2;\n}\n');
  write(repo, 'src/App.java', 'package demo;\nclass App { void go(Helper h) {} }\n');
  write(repo, 'web/ui.ts', 'export function show() { return ""; }\n');
  sh(repo, ['add', '.']);
  sh(repo, ['commit', '-m', 'base']);
  const base = git.revParse(repo, 'HEAD');

  write(repo, 'src/App.java', [
    'package demo;',
    'import com.ext.Rates;',
    'import com.up.UpstreamValidator;',
    'class App {',
    '  void go(Helper h, UpstreamValidator uv, OrderEvent evt) {',
    '    int b = h.fetchBalance("u1");',
    '    uv.verifyLimit(b);',
    '    Rates.convertUsd(b);',
    '  }',
    '}',
  ].join('\n') + '\n');
  write(repo, 'web/ui.ts', 'import { formatMoney } from "../src/types";\nexport function show() { return formatMoney(100, "USD"); }\n');
  sh(repo, ['add', '.']);
  sh(repo, ['commit', '-m', 'head']);
  const head = git.revParse(repo, 'HEAD');
  const parsed = parsePatch(git.diffPatch(repo, base, head));

  // Upstream related repo
  const upstreamDir = tmpDir('arw-callee-up-');
  sh(upstreamDir, ['init', '-b', 'main']);
  write(upstreamDir, 'src/UpstreamValidator.java', [
    'package com.up;',
    'public class UpstreamValidator {',
    '  public void verifyLimit(int cents) {',
    '    if (cents < 0) throw new IllegalStateException("negative");',
    '  }',
    '}',
  ].join('\n') + '\n');
  sh(upstreamDir, ['add', '.']);
  sh(upstreamDir, ['commit', '-m', 'up']);
  const upSha = git.revParse(upstreamDir, 'HEAD');

  // Fake ~/.m2 repo with a -sources.jar built with Node zlib
  const m2Root = tmpDir('arw-m2-');
  const jarDir = path.join(m2Root, 'com', 'ext', 'rates-lib', '2.0.0');
  fs.mkdirSync(jarDir, { recursive: true });
  const jarPath = path.join(jarDir, 'rates-lib-2.0.0-sources.jar');
  fs.writeFileSync(jarPath, makeZip({
    'com/ext/Rates.java': 'package com.ext;\npublic class Rates {\n  public static long convertUsd(int cents) throws ArithmeticException {\n    if (cents < 0) throw new ArithmeticException("neg");\n    return cents;\n  }\n}\n',
  }));
  assert.match(readZipEntry(jarPath, 'com/ext/Rates.java'), /convertUsd/);

  const indexes = [
    indexFile('src/Helper.java', fs.readFileSync(path.join(repo, 'src/Helper.java'), 'utf8')),
    indexFile('src/App.java', fs.readFileSync(path.join(repo, 'src/App.java'), 'utf8')),
  ];
  const res = buildCalleeCards({
    cwd: repo,
    head,
    parsed,
    indexes,
    upstream: [{ name: 'acme/up', dir: upstreamDir, sha: upSha, role: 'upstream' }],
    discovery: { dependencies: [{ groupId: 'com.ext', artifactId: 'rates-lib', version: '2.0.0' }] },
    m2Repo: m2Root,
  });

  assert.ok(res.cards.some((c) => c.symbol === 'Helper.fetchBalance' && c.source === 'repo'), 'missing repo callee card');
  assert.ok(res.cards.some((c) => c.symbol === 'UpstreamValidator.verifyLimit' && c.source.startsWith('upstream:')), 'missing upstream callee card');
  assert.ok(res.cards.some((c) => c.symbol === 'Rates.convertUsd' && c.source === 'm2-sources'), 'missing m2 sources.jar card');
  assert.ok(res.cards.some((c) => c.symbol === 'formatMoney' && c.source === 'dts'), 'missing .d.ts card');
  assert.ok(res.cards.some((c) => c.symbol === 'OrderEvent' && c.source === 'wire'), 'missing .proto wire card');
  for (const c of res.cards) {
    assert.ok(c.lines.length <= 15, `card ${c.symbol} exceeded 15 lines`);
  }
  const md = renderCalleeCards(res);
  assert.match(md, /Callee contract cards/);
  assert.match(md, /Helper\.fetchBalance/);
  assert.match(md, /Rates\.convertUsd/);
});

test('ast-cli Tier 1 gracefully falls back to T0 when missing and tags T1 when a stub ctags CLI succeeds', () => {
  const repo = tmpDir('arw-ast-cli-');
  write(repo, 'svc/app.go', 'package svc\nfunc Run() {}\n');
  const idx = indexFile('svc/app.go', 'package svc\nfunc Run() {}\n');

  const off = refineWithCli({ cwd: repo, indexes: [idx], env: { ARW_AST_ENGINE: 'structural' } });
  assert.deepEqual(off.tiers, {});

  // Stub node script mimicking universal-ctags JSON output
  const stub = path.join(repo, process.platform === 'win32' ? 'fake-ctags.cmd' : 'fake-ctags.sh');
  const js = path.join(repo, 'fake-ctags.js');
  fs.writeFileSync(js, `
    if (process.argv.includes('--version')) { console.log('Universal Ctags 6.0.0'); process.exit(0); }
    console.log(JSON.stringify({ _type: 'tag', name: 'Run', path: 'svc/app.go', kind: 'func', line: 2, end: 2 }));
  `);
  if (process.platform === 'win32') {
    fs.writeFileSync(stub, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  } else {
    fs.writeFileSync(stub, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  }

  const on = refineWithCli({ cwd: repo, indexes: [idx], env: { ARW_AST_ENGINE: 'ctags', ARW_CTAGS_BIN: stub } });
  assert.equal(on.tiers.go, 'T1');
  assert.equal(on.tool, 'ctags');
});

test('dependency version bumps in manifests trigger CK-CP-1 viewpoint check', () => {
  const checklist = '- CK-CP-1: Public API, message and database contract changes are backward compatible or versioned.\n';
  const parsed = [{
    path: 'pom.xml',
    hunks: [{
      lines: [
        { type: '-', old_line: 10, text: '      <version>1.2.0</version>' },
        { type: '+', new_line: 10, text: '      <version>2.0.0</version>' },
      ],
    }],
  }];
  const checks = selectChecks(parsed, checklist);
  assert.ok(checks.includes('CK-CP-1'), 'pom.xml dependency bump should trigger CK-CP-1');
});
