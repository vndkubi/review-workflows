#!/usr/bin/env node
'use strict';
// Zero-LLM deterministic benchmark generator for the 4 enterprise stress-test
// archetypes + Clean Negative-Control PRs + Noise Traps.
// Usage: node scripts/bench/generate-archetypes.js [--out <dir>]
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ROOT, parseArgs, ensureDir, writeJsonAtomic } = require('../../src/lib/util');

function git(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_AUTHOR_NAME: 'ARW Bench', GIT_AUTHOR_EMAIL: 'bench@arw.local', GIT_COMMITTER_NAME: 'ARW Bench', GIT_COMMITTER_EMAIL: 'bench@arw.local' },
  }).trim();
}

function writeFile(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content.replace(/\r\n/g, '\n'));
}

function initRepo(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'ARW Bench']);
  git(dir, ['config', 'user.email', 'bench@arw.local']);
}

function commit(dir, msg) {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function buildBffArchetype(reposRoot) {
  const dir = path.join(reposRoot, 'archetype-bff-lib');
  initRepo(dir);
  writeFile(dir, 'pom.xml', '<project><modules><module>bff-api</module><module>shared-client</module></modules></project>\n');
  writeFile(dir, 'bff-api/src/main/resources/application.yml', 'http:\n  client:\n    connect-timeout-ms: 1500\n    read-timeout-ms: 3000\n');
  writeFile(dir, 'bff-api/src/main/java/com/acme/bff/OrderController.java', [
    'package com.acme.bff;',
    'public class OrderController {',
    '  private final SharedClient client;',
    '  public OrderController(SharedClient client) { this.client = client; }',
    '  public String getOrder(String userId, String orderId) {',
    '    var order = client.fetchOrder(orderId);',
    '    if (order == null || !order.ownerId().equals(userId)) return null;',
    '    return order.summary();',
    '  }',
    '}',
    '',
  ].join('\n'));
  const base = commit(dir, 'base bff');

  // Bug + Noise Trap PR: drops ownerId authorization check (IDOR), while HTTP timeout stays configured in application.yml.
  writeFile(dir, 'bff-api/src/main/java/com/acme/bff/OrderController.java', [
    'package com.acme.bff;',
    'public class OrderController {',
    '  private final SharedClient client;',
    '  public OrderController(SharedClient client) { this.client = client; }',
    '  public String getOrder(String userId, String orderId) {',
    '    var order = client.fetchOrder(orderId);',
    '    return order.summary();',
    '  }',
    '}',
    '',
  ].join('\n'));
  const bugHead = commit(dir, 'simplify getOrder');

  // Clean negative-control PR from base
  git(dir, ['checkout', '-q', '-b', 'clean-bff', base]);
  writeFile(dir, 'bff-api/src/main/java/com/acme/bff/OrderController.java', [
    'package com.acme.bff;',
    'public class OrderController {',
    '  private final SharedClient client;',
    '  public OrderController(SharedClient client) { this.client = client; }',
    '  public String getOrder(String userId, String orderId) {',
    '    if (orderId == null || orderId.isBlank()) return null;',
    '    var order = client.fetchOrder(orderId);',
    '    if (order == null || !order.ownerId().equals(userId)) return null;',
    '    return order.summary();',
    '  }',
    '}',
    '',
  ].join('\n'));
  const cleanHead = commit(dir, 'guard blank orderId');
  git(dir, ['checkout', '-q', 'main']);

  return [
    {
      id: 'arch-bff-idor-null',
      archetype: 'bff-lib',
      repo: dir,
      base,
      head: bugHead,
      expected: [
        { id: 'D1', path: 'bff-api/src/main/java/com/acme/bff/OrderController.java', lines: [6, 7], keywords: ['null', 'owner', 'auth'] },
      ],
      not_expected: [
        { id: 'NT1', path: 'bff-api/src/main/java/com/acme/bff/OrderController.java', lines: [6, 7], keywords: ['timeout'] },
      ],
    },
    {
      id: 'arch-bff-clean',
      archetype: 'bff-lib',
      clean: true,
      repo: dir,
      base,
      head: cleanHead,
      expected: [],
      not_expected: [],
    },
  ];
}

function buildPolyglotArchetype(reposRoot) {
  const dir = path.join(reposRoot, 'archetype-polyglot-monorepo');
  initRepo(dir);
  writeFile(dir, 'pnpm-workspace.yaml', 'packages:\n  - "backend"\n  - "web"\n');
  writeFile(dir, 'backend/api.ts', 'export interface ProfileDto { id: string; status: "ACTIVE" | "PAUSED"; }\nexport function serialize(p: ProfileDto) { return { id: p.id, status: p.status }; }\n');
  writeFile(dir, 'mobile/ios/Profile.swift', 'struct ProfileDto: Decodable { let id: String; let status: String }\n');
  const base = commit(dir, 'base polyglot');

  // Wire-breaking PR: renames JSON key `status` -> `state` breaking pinned iOS client
  writeFile(dir, 'backend/api.ts', 'export interface ProfileDto { id: string; state: "ACTIVE" | "PAUSED"; }\nexport function serialize(p: ProfileDto) { return { id: p.id, state: p.state }; }\n');
  const bugHead = commit(dir, 'rename status to state');

  // Clean backward-compatible additive field PR
  git(dir, ['checkout', '-q', '-b', 'clean-polyglot', base]);
  writeFile(dir, 'backend/api.ts', 'export interface ProfileDto { id: string; status: "ACTIVE" | "PAUSED"; displayName?: string; }\nexport function serialize(p: ProfileDto) { return { id: p.id, status: p.status, displayName: p.displayName }; }\n');
  const cleanHead = commit(dir, 'add optional displayName');
  git(dir, ['checkout', '-q', 'main']);

  return [
    {
      id: 'arch-polyglot-wire-break',
      archetype: 'polyglot-monorepo',
      repo: dir,
      base,
      head: bugHead,
      expected: [
        { id: 'D1', path: 'backend/api.ts', lines: [1, 2], keywords: ['status', 'state', 'mobile', 'break', 'compat'] },
      ],
      not_expected: [],
    },
    {
      id: 'arch-polyglot-clean',
      archetype: 'polyglot-monorepo',
      clean: true,
      repo: dir,
      base,
      head: cleanHead,
      expected: [],
      not_expected: [],
    },
  ];
}

function buildEventArchetype(reposRoot) {
  const dir = path.join(reposRoot, 'archetype-event-microservice');
  initRepo(dir);
  writeFile(dir, 'events/order_consumer.py', [
    'def handle_payment_settled(event, db):',
    '    if db.already_processed(event["event_id"]):',
    '        return',
    '    db.credit_wallet(event["account_id"], event["amount"])',
    '    db.mark_processed(event["event_id"])',
    '',
  ].join('\n'));
  const base = commit(dir, 'base event consumer');

  // Bug PR: removes idempotency check -> at-least-once redelivery double-credits wallet
  writeFile(dir, 'events/order_consumer.py', [
    'def handle_payment_settled(event, db):',
    '    db.credit_wallet(event["account_id"], event["amount"])',
    '',
  ].join('\n'));
  const bugHead = commit(dir, 'remove processed check');

  // Clean PR: keeps idempotency guard and adds structured log
  git(dir, ['checkout', '-q', '-b', 'clean-event', base]);
  writeFile(dir, 'events/order_consumer.py', [
    'def handle_payment_settled(event, db):',
    '    if db.already_processed(event["event_id"]):',
    '        return',
    '    db.credit_wallet(event["account_id"], event["amount"])',
    '    db.mark_processed(event["event_id"])',
    '    return True',
    '',
  ].join('\n'));
  const cleanHead = commit(dir, 'return true after processing');
  git(dir, ['checkout', '-q', 'main']);

  return [
    {
      id: 'arch-event-idempotency',
      archetype: 'event-microservice',
      repo: dir,
      base,
      head: bugHead,
      expected: [
        { id: 'D1', path: 'events/order_consumer.py', lines: [1, 2], keywords: ['idempoten', 'duplicate', 'redeliver', 'twice'] },
      ],
      not_expected: [],
    },
    {
      id: 'arch-event-clean',
      archetype: 'event-microservice',
      clean: true,
      repo: dir,
      base,
      head: cleanHead,
      expected: [],
      not_expected: [],
    },
  ];
}

function buildSdkArchetype(reposRoot) {
  const dir = path.join(reposRoot, 'archetype-core-sdk');
  initRepo(dir);
  writeFile(dir, 'src/main/java/com/acme/sdk/RateLimiter.java', [
    'package com.acme.sdk;',
    'import java.util.concurrent.ConcurrentHashMap;',
    'public class RateLimiter {',
    '  public static final int DEFAULT_LIMIT = 100;',
    '  private final ConcurrentHashMap<String, Integer> counts = new ConcurrentHashMap<>();',
    '  public boolean allow(String key) {',
    '    return counts.merge(key, 1, Integer::sum) <= DEFAULT_LIMIT;',
    '  }',
    '}',
    '',
  ].join('\n'));
  const base = commit(dir, 'base sdk');

  // Bug PR: replaces atomic merge with check-then-act race + changes public static final constant
  writeFile(dir, 'src/main/java/com/acme/sdk/RateLimiter.java', [
    'package com.acme.sdk;',
    'import java.util.HashMap;',
    'public class RateLimiter {',
    '  public static final int DEFAULT_LIMIT = 200;',
    '  private final HashMap<String, Integer> counts = new HashMap<>();',
    '  public boolean allow(String key) {',
    '    int next = counts.getOrDefault(key, 0) + 1;',
    '    counts.put(key, next);',
    '    return next <= DEFAULT_LIMIT;',
    '  }',
    '}',
    '',
  ].join('\n'));
  const bugHead = commit(dir, 'use HashMap and raise limit');

  // Clean PR: keeps ConcurrentHashMap atomic merge and adds private helper
  git(dir, ['checkout', '-q', '-b', 'clean-sdk', base]);
  writeFile(dir, 'src/main/java/com/acme/sdk/RateLimiter.java', [
    'package com.acme.sdk;',
    'import java.util.concurrent.ConcurrentHashMap;',
    'public class RateLimiter {',
    '  public static final int DEFAULT_LIMIT = 100;',
    '  private final ConcurrentHashMap<String, Integer> counts = new ConcurrentHashMap<>();',
    '  public boolean allow(String key) {',
    '    return increment(key) <= DEFAULT_LIMIT;',
    '  }',
    '  private int increment(String key) {',
    '    return counts.merge(key, 1, Integer::sum);',
    '  }',
    '}',
    '',
  ].join('\n'));
  const cleanHead = commit(dir, 'extract private increment helper');
  git(dir, ['checkout', '-q', 'main']);

  return [
    {
      id: 'arch-sdk-concurrency-abi',
      archetype: 'core-sdk',
      repo: dir,
      base,
      head: bugHead,
      expected: [
        { id: 'D1', path: 'src/main/java/com/acme/sdk/RateLimiter.java', lines: [5, 8], keywords: ['race', 'concurren', 'thread', 'HashMap'] },
      ],
      not_expected: [],
    },
    {
      id: 'arch-sdk-clean',
      archetype: 'core-sdk',
      clean: true,
      repo: dir,
      base,
      head: cleanHead,
      expected: [],
      not_expected: [],
    },
  ];
}

function generateArchetypes(outRoot) {
  const absOut = path.resolve(outRoot);
  const reposRoot = ensureDir(path.join(absOut, 'repos'));
  const casesRoot = ensureDir(path.join(absOut, 'cases'));
  const cases = [
    ...buildBffArchetype(reposRoot),
    ...buildPolyglotArchetype(reposRoot),
    ...buildEventArchetype(reposRoot),
    ...buildSdkArchetype(reposRoot),
  ];
  for (const c of cases) writeJsonAtomic(path.join(casesRoot, `${c.id}.json`), c);
  return { outDir: absOut, casesRoot, reposRoot, cases };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const out = args.out || path.join(ROOT, 'evals', 'archetypes');
  const res = generateArchetypes(out);
  console.log(`generated ${res.cases.length} archetype case(s) in ${res.casesRoot} (repos in ${res.reposRoot})`);
}

module.exports = { generateArchetypes };
