'use strict';
// AI-SETUP.md is followed to the letter by a coding assistant on a new
// machine: every flag, preset and command it names must exist. Incident: after
// the PR-code execution stack was removed (22b8279) it still told assistants
// to install Docker and Maven, pass -WithDocker and apply a java-docker preset.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const DOCS = ['AI-SETUP.md', 'README.md'];

const ps1Params = new Set([...read('scripts/setup.ps1').matchAll(/\[(?:switch|string)\]\$(\w+)/g)].map((m) => m[1].toLowerCase()));
const shFlags = new Set([...read('scripts/setup.sh').matchAll(/^\s*(--[a-z][a-z-]*)(?:=\*)?\)/gm)].map((m) => m[1]));
const helpText = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli', 'arw.js'), '--help'], { encoding: 'utf8' }).stdout || '';
const subcommands = new Set([...helpText.matchAll(/\barw (\w[\w-]*)/g)].map((m) => m[1]));

// Inline code spans and fenced code blocks: where commands are written.
function codeOf(text) {
  const blocks = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const rest = text.replace(/```[\s\S]*?```/g, '');
  const spans = [...rest.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
  return { blocks, spans, all: [...blocks, ...spans] };
}

test('setup.ps1 switches named in the setup docs exist in the script', () => {
  for (const doc of DOCS) {
    const text = read(doc);
    const named = new Set();
    for (const line of text.split(/\r?\n/).filter((l) => l.includes('setup.ps1'))) {
      for (const m of line.matchAll(/(?:^|[\s[(])-([A-Z][A-Za-z]+)/g)) named.add(m[1]);
    }
    for (const span of codeOf(text).spans) {
      const m = /^-([A-Z][A-Za-z]+)$/.exec(span.trim());
      if (m) named.add(m[1]);
    }
    for (const name of named) {
      if (['ExecutionPolicy', 'File'].includes(name)) continue;
      assert.ok(ps1Params.has(name.toLowerCase()), `${doc} names -${name}, which scripts/setup.ps1 does not declare`);
    }
  }
});

test('--flags named alone in AI-SETUP.md exist in setup.sh or in arw --help', () => {
  assert.ok(helpText.includes('arw setup'), 'arw --help printed its usage');
  for (const span of codeOf(read('AI-SETUP.md')).spans) {
    const m = /^(--[a-z][a-z-]*)$/.exec(span.trim());
    if (!m) continue;
    assert.ok(shFlags.has(m[1]) || helpText.includes(m[1]), `AI-SETUP.md names ${m[1]}, known to neither scripts/setup.sh nor arw --help`);
  }
  for (const doc of DOCS) {
    for (const line of read(doc).split(/\r?\n/).filter((l) => l.includes('setup.sh'))) {
      for (const m of line.matchAll(/(?:^|[\s[(])(--[a-z][a-z-]*)/g)) {
        assert.ok(shFlags.has(m[1]), `${doc} passes ${m[1]} to setup.sh, which does not parse it`);
      }
    }
  }
});

test('presets named in the setup docs exist', () => {
  const ids = new Set(require('../src/lib/setup').PRESETS.map((p) => p.id));
  for (const doc of DOCS) {
    const text = read(doc);
    assert.ok(!/java-docker/.test(text), `${doc} names the removed java-docker preset`);
    for (const m of text.matchAll(/--preset[ =]([a-z][\w-]*)/g)) assert.ok(ids.has(m[1]), `${doc} names preset ${m[1]}; presets: ${[...ids].join(', ')}`);
  }
});

test('arw subcommands written in the setup docs exist', () => {
  for (const doc of DOCS) {
    for (const code of codeOf(read(doc)).all) {
      for (const m of code.matchAll(/(?:^|[\s(])(?:arw|node src[\\/]cli[\\/]arw\.js)\s+([a-z][\w-]*)/gm)) {
        assert.ok(subcommands.has(m[1]), `${doc} runs "arw ${m[1]}", which arw --help does not list`);
      }
    }
  }
});

test('AI-SETUP.md does not mention the removed PR-code execution stack', () => {
  const text = read('AI-SETUP.md');
  const m = /docker|proof tests?|sandbox setup|mvnw|gradlew|with-?docker/i.exec(text);
  assert.ok(!m, m && `AI-SETUP.md still mentions "${m[0]}" (removed in 22b8279: reviews are static)`);
});
