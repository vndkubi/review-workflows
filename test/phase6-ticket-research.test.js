'use strict';
// Phase 6C TDD: Prefix-routed MCP ticket research stage.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');

function withEnv(vars, fn) {
  const before = {};
  for (const k of Object.keys(vars)) {
    before[k] = process.env[k];
    if (vars[k] == null) delete process.env[k];
    else process.env[k] = vars[k];
  }
  const restore = () => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.finally(restore);
    restore();
    return r;
  } catch (err) {
    restore();
    throw err;
  }
}

const { ticketPrefix, parsePrefixSpaces, resolveResearchSources, researchTicket } = require('../src/lib/ticket-research');

test('6C: ticketPrefix and parsePrefixSpaces parse prefix-to-space rules cleanly', () => {
  assert.equal(ticketPrefix('PAY-123'), 'PAY');
  assert.equal(ticketPrefix('auth2-9'), 'AUTH2');
  assert.equal(ticketPrefix('invalid'), '');
  const rules = parsePrefixSpaces('PAY:PAYMENTS|BILLING, AUTH:SEC, *:ENG');
  assert.deepEqual(rules, [
    { prefix: 'PAY', spaces: ['PAYMENTS', 'BILLING'] },
    { prefix: 'AUTH', spaces: ['SEC'] },
    { prefix: '*', spaces: ['ENG'] },
  ]);
});

test('6C: resolveResearchSources combines ARW_KB_PREFIX_SPACES and multi-MCP config/mcp.json sources by prefix + wildcard', () => {
  const mcpConfig = {
    atlassian: { transport: 'stdio', command: 'mcp-atlassian', args: [] },
    notion: { transport: 'http', url: 'https://mcp.example.local/notion' },
    research: {
      sources: [
        { name: 'pay-notion', server: 'notion', prefixes: ['PAY'], tool: 'notion_search', args: { query: '{query}' } },
        { name: 'eng-handbook', server: 'notion', prefixes: ['*'], tool: 'notion_search', args: { query: '{query}', prefix: '{prefix}' } },
        { name: 'hr-only', server: 'notion', prefixes: ['HR'], tool: 'notion_search', args: { query: '{query}' } },
      ],
    },
  };
  const paySources = resolveResearchSources('PAY-42', { mcpConfig, env: { ARW_KB_PREFIX_SPACES: 'PAY:PAYMENTS|LEDGER,AUTH:SEC,*:ENG' } });
  const names = paySources.map((s) => s.name);
  assert.ok(names.includes('confluence-payments'));
  assert.ok(names.includes('confluence-ledger'));
  assert.ok(names.includes('confluence-eng'));
  assert.ok(names.includes('pay-notion'));
  assert.ok(names.includes('eng-handbook'));
  assert.ok(!names.includes('confluence-sec'));
  assert.ok(!names.includes('hr-only'));
});

test('6C: researchTicket lets model propose queries, harness calls MCP, redacts secrets, and writes quotable evidence/kb-*.md', async () => {
  const dir = tmpDir('arw-research-');
  const mcpConfig = {
    atlassian: { transport: 'stdio', command: 'fake', args: [] },
    wiki: { transport: 'stdio', command: 'fake-wiki', args: [] },
    research: {
      sources: [
        {
          name: 'internal-wiki',
          server: 'wiki',
          prefixes: ['PAY'],
          tool: 'wiki_search',
          args: { q: '{query}', ticket: '{key}' },
          fetch_tool: 'wiki_get',
          fetch_args: { doc_id: '{id}' },
        },
      ],
    },
  };
  const mcpCalls = [];
  const fakeFactory = (server) => ({
    connect: async () => {},
    close: async () => {},
    callTool: async (tool, args) => {
      mcpCalls.push({ server: server.name, tool, args });
      if (tool === 'confluence_search') return JSON.stringify({ results: [{ id: '9001', title: 'Payment Refund Policy' }] });
      if (tool === 'confluence_get_page') return JSON.stringify({ id: '9001', title: 'Payment Refund Policy', markdown: 'Refunds within 30 days require idempotency_key. Token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890' });
      if (tool === 'wiki_search') return JSON.stringify({ items: [{ id: 'doc-7', title: 'Ledger Rules' }] });
      if (tool === 'wiki_get') return JSON.stringify({ id: 'doc-7', title: 'Ledger Rules', text: 'All ledger entries must balance to zero.' });
      return '[]';
    },
  });
  const executor = async () => ({
    ok: true,
    output: JSON.stringify({
      schema_version: '1.0',
      ticket: 'PAY-101',
      queries: [{ query: 'refund idempotency', rationale: 'Check refund policy and ledger invariants' }],
    }),
    exit_code: 0,
    elapsed_ms: 10,
    usage: { input_tokens: 50, output_tokens: 20 },
  });

  const res = await researchTicket({
    dir,
    key: 'PAY-101',
    ticketText: '# PAY-101: Support partial refunds',
    executor,
    mcpClientFactory: fakeFactory,
    mcpConfig,
    env: { ARW_KB_PREFIX_SPACES: 'PAY:PAYMENTS', ARW_RESEARCH_MAX_PAGES: '6' },
  });

  assert.equal(res.status, 'EXECUTED_PASS');
  assert.equal(res.articles.length, 2);
  const confFile = path.join(dir, 'evidence', 'kb-confluence-payments-9001.md');
  const wikiFile = path.join(dir, 'evidence', 'kb-internal-wiki-doc-7.md');
  assert.ok(fs.existsSync(confFile), 'Confluence KB article saved');
  assert.ok(fs.existsSync(wikiFile), 'Wiki KB article saved');
  const confText = fs.readFileSync(confFile, 'utf8');
  assert.match(confText, /idempotency_key/);
  assert.doesNotMatch(confText, /ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890/, 'secret must be redacted');
  assert.ok(mcpCalls.some((c) => c.tool === 'confluence_search' && /space = "PAYMENTS"/.test(c.args.query)));
  assert.ok(mcpCalls.some((c) => c.tool === 'wiki_search' && c.args.q === 'refund idempotency'));
});

test('6C: researchTicket skips cleanly when ARW_TICKET_RESEARCH=off or prefix has no matching sources', async () => {
  const dir = tmpDir('arw-research-skip-');
  const r1 = await researchTicket({ dir, key: 'PAY-1', ticketText: 'x', executor: async () => { throw new Error('must not run'); }, mcpConfig: {}, env: { ARW_TICKET_RESEARCH: 'off' } });
  assert.equal(r1.status, 'SKIPPED');
  const r2 = await researchTicket({ dir, key: 'OPS-9', ticketText: 'x', executor: async () => { throw new Error('must not run'); }, mcpConfig: { atlassian: { command: 'x' } }, env: { ARW_KB_PREFIX_SPACES: 'PAY:PAYMENTS' } });
  assert.equal(r2.status, 'SKIPPED');
});
