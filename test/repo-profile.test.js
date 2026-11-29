'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const { buildRepoProfile, renderProfileSummary, renderProfileLine } = require('../src/lib/repo-profile');

test('repo-profile detects polyglot monorepo languages, build systems, contracts, risk surfaces and archetypes', () => {
  const repo = tmpDir('arw-prof-poly-');
  sh(repo, ['init', '-b', 'main']);
  write(repo, 'pom.xml', '<project><groupId>com.acme</groupId><artifactId>root</artifactId><version>1.0</version><modules><module>api</module><module>billing</module></modules></project>\n');
  write(repo, 'api/pom.xml', '<project><parent><groupId>com.acme</groupId><artifactId>root</artifactId><version>1.0</version></parent><artifactId>api</artifactId></project>\n');
  write(repo, 'api/src/main/java/com/acme/AuthController.java', 'package com.acme;\nclass AuthController {}\n');
  write(repo, 'billing/pom.xml', '<project><parent><groupId>com.acme</groupId><artifactId>root</artifactId><version>1.0</version></parent><artifactId>billing</artifactId></project>\n');
  write(repo, 'billing/src/main/java/com/acme/PaymentService.java', 'package com.acme;\nclass PaymentService {}\n');
  write(repo, 'web/package.json', JSON.stringify({ name: '@acme/web', workspaces: ['packages/*'] }));
  write(repo, 'web/src/App.tsx', 'export function App() { return null; }\n');
  write(repo, 'web/src/api.ts', 'export const fetchUser = () => fetch("/api/users");\n');
  write(repo, 'proto/orders.proto', 'syntax = "proto3";\nmessage Order { string id = 1; }\n');
  write(repo, 'db/migrations/V1__init.sql', 'CREATE TABLE orders (id INT);\n');
  sh(repo, ['add', '.']);
  sh(repo, ['commit', '-m', 'init']);

  const prof = buildRepoProfile({ checkout: repo, rev: 'HEAD', repo: 'acme/platform', probeTools: false });
  assert.equal(prof.schema_version, '1.0');
  assert.equal(prof.repo, 'acme/platform');
  assert.ok(prof.languages.some((l) => l.lang === 'java' && l.files === 2));
  assert.ok(prof.languages.some((l) => l.lang === 'typescript' && l.files === 2));
  assert.ok(prof.build_systems.includes('maven'));
  assert.ok(prof.build_systems.includes('npm'));
  assert.ok(prof.contract_files.proto.includes('proto/orders.proto'));
  assert.ok(prof.contract_files.migrations.includes('db/migrations/V1__init.sql'));
  assert.ok(prof.risk_surfaces.includes('auth'));
  assert.ok(prof.risk_surfaces.includes('money'));
  assert.ok(prof.risk_surfaces.includes('db_migrations'));
  assert.ok(prof.archetype_hints.includes('polyglot-monorepo'));
  assert.ok(prof.archetype_hints.includes('multi-module-backend'));

  const summary = renderProfileSummary(prof);
  assert.match(summary, /## Repository profile/);
  assert.match(summary, /java/);
  assert.match(summary, /typescript/);
  const line = renderProfileLine(prof);
  assert.match(line, /maven/);
  assert.match(line, /polyglot-monorepo/);
});

test('repo-profile detects Go/Rust SDK archetype', () => {
  const repo = tmpDir('arw-prof-sdk-');
  sh(repo, ['init', '-b', 'main']);
  write(repo, 'go.mod', 'module github.com/acme/sdk\n\ngo 1.22\n');
  write(repo, 'pkg/client.go', 'package sdk\nfunc NewClient() {}\n');
  write(repo, 'pkg/client_test.go', 'package sdk\nfunc TestClient() {}\n');
  sh(repo, ['add', '.']);
  sh(repo, ['commit', '-m', 'init']);

  const prof = buildRepoProfile({ checkout: repo, rev: 'HEAD', repo: 'acme/sdk', probeTools: false });
  assert.ok(prof.build_systems.includes('go'));
  assert.ok(prof.languages.some((l) => l.lang === 'go'));
  assert.ok(prof.archetype_hints.includes('library-sdk'));
});
