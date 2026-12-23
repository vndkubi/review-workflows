'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
const { sha256 } = require('../src/lib/util');
const { eventStats, toolSummary, attribution } = require('../src/lib/token-attribution');

test('returned ranges exclude an unread tail even if another worker quotes it', () => {
  const { returnedSummary } = require('../src/lib/token-attribution');
  const q = {path:'private.java',revision:'base',start:9,end:14};
  const text = 'private.java (base) lines 9-10 of 25:\n 9| secret\n10| x';
  function log(tool,args,body) {
    const event = JSON.parse(mcpEvent(tool,args,{content:[{type:'text',text:body}]}));
    event.item.status = 'completed';
    return eventStats(JSON.stringify(event)).tools;
  }
  const batch = rows => log('arw_read_batch',{requests:[q,q]},JSON.stringify({results:rows}));
  const ok = {index:1,status:'TRUNCATED',next_start:11,text};
  const tools = batch([ok,{index:0,status:'ERROR'}]);
  const quotes = [{file:tools[0].reads[0].file,start:12,end:13}];
  const single = body => log('arw_read_lines',q,body);
  const entries = [{stage:'Technical',tools},{stage:'Free review',tools:single(text.replace(':\n 9| secret\n10| x',': [N|code]\n9|secret\n10|x'))}];
  assert.equal(toolSummary(entries,quotes).tools.find(t=>t.name==='arw_read_batch').quoted_reads,2);
  const got = returnedSummary(entries,quotes);
  assert.equal(got.cross_reads,1);
  assert.equal(got.ranges,2);
  assert.equal(got.lines,4);
  assert.equal(got.error,1);
  assert.deepEqual(got.tools.map(t=>t.quoted_reads),[0,0]);
  assert.doesNotMatch(JSON.stringify([entries,got]),/private|secret/);
  for (const bad of [text.replace('10|','11|'),text.replace('base','head'),text.replace('private','wrong'),text+'\n11| extra','ok']) {
    assert.equal(returnedSummary([{tools:single(bad)}]).unknownItems,1);
  }
  assert.equal(returnedSummary([{tools:batch([ok,ok])}]).unknownCalls,1);
  const empty = {index:0,status:'TRUNCATED',next_start:9,text:''};
  assert.equal(returnedSummary([{tools:batch([empty,ok])}]).empty,1);
});

function mcpEvent(tool, args, result = { content: [{ type: 'text', text: 'ok' }] }) {
  return JSON.stringify({
    type: 'item.completed',
    item: {
      type: 'mcp_tool_call',
      server: 'arw_graph',
      tool,
      arguments: args,
      ...(result === null ? {} : { result }),
    },
  });
}

test('8. batch_roundtrips_vs_logical_reads: tracks calls vs logical_reads, cross-tool repeats/overlaps/quotes/cross-stage, revision isolation, errors and privacy', () => {
  const lines = [
    // Single read: A:1-20 (head -> normalized to reviewed)
    mcpEvent('arw_read_lines', { path: 'secret/A.java', start: 1, end: 20, revision: 'head' }),
    // Batch read (3 requests): exact repeat A:1-20, overlap A:15-30, new B:1-10
    mcpEvent('arw_read_batch', {
      requests: [
        { path: 'secret/A.java', start: 1, end: 20 },
        { path: 'secret/A.java', start: 15, end: 30, revision: 'head' },
        { path: 'secret/B.java', start: 1, end: 10 },
      ],
    }),
  ].join('\n');

  const { tools, partial } = eventStats(lines);
  assert.equal(partial, false);
  // Must NOT flatten batch into multiple events (preserves mcp_calls parity)
  assert.equal(tools.length, 2);
  assert.equal(tools[0].logical_reads, 1);
  assert.equal(tools[1].logical_reads, 3);
  assert.equal(tools[1].reads.length, 3);
  // Privacy: no raw path or filename ever leaves eventStats
  assert.ok(!JSON.stringify(tools).includes('secret'));
  assert.ok(!JSON.stringify(tools).includes('A.java'));

  const quoteA = { file: sha256(JSON.stringify(['', 'reviewed', 'secret/A.java'])), start: 18, end: 22 };
  const summary = toolSummary([{ stage: 'Technical', tools }], [quoteA]);
  assert.ok(!JSON.stringify(summary).includes('secret'));

  const byName = Object.fromEntries(summary.tools.map((x) => [x.name, x]));
  assert.equal(byName.arw_read_lines.calls, 1);
  assert.equal(byName.arw_read_lines.logical_reads, 1);
  assert.equal(byName.arw_read_lines.quoted_reads, 1);

  assert.equal(byName.arw_read_batch.calls, 1);
  assert.equal(byName.arw_read_batch.logical_reads, 3);
  assert.equal(byName.arw_read_batch.repeated, 1);
  assert.equal(byName.arw_read_batch.overlap, 1);
  assert.equal(byName.arw_read_batch.quoted_reads, 2);

  // Total across both tools: 2 round-trip calls, 4 logical reads
  const totalCalls = summary.tools.reduce((s, x) => s + x.calls, 0);
  const totalLogical = summary.tools.reduce((s, x) => s + x.logical_reads, 0);
  assert.equal(totalCalls, 2);
  assert.equal(totalLogical, 4);

  // Cross-stage read (Technical single -> Free review batch) + base revision isolation
  const freeEvents = eventStats([
    mcpEvent('arw_read_batch', {
      requests: [
        { path: 'secret/B.java', start: 1, end: 10 }, // cross-stage repeat with Technical's B:1-10
        { path: 'secret/A.java', start: 1, end: 20, revision: 'base' }, // different revision: neither repeat nor overlap
      ],
    }, null), // missing result -> unknown_bytes = 1
  ].join('\n')).tools;

  const s2 = toolSummary([
    { stage: 'Technical', tools },
    { stage: 'Free review', tools: freeEvents },
  ], [quoteA]);
  assert.equal(s2.cross_reads, 1);
  const b2 = s2.tools.find((x) => x.name === 'arw_read_batch');
  assert.equal(b2.calls, 2);
  assert.equal(b2.logical_reads, 5);
  assert.equal(b2.repeated, 2); // A:1-20 + B:1-10 (base A:1-20 is isolated)
  assert.equal(b2.overlap, 1); // base A:1-20 must NOT count as overlap with head
  assert.equal(b2.unknown_bytes, 1);
});

test('batch envelope errors, malformed sub-items, and attribution() mcp_calls parity', () => {
  const lines = [
    // Rejected envelopes -> 0 logical_reads
    mcpEvent('arw_read_batch', { requests: [] }, { content: [{ type: 'text', text: 'err' }], isError: true }),
    mcpEvent('arw_read_batch', {
      requests: Array.from({ length: 5 }, () => ({ path: 'a.js', start: 1, end: 2 })),
    }, { content: [{ type: 'text', text: 'err' }], isError: true }),
    // Valid envelope with 3 requests: 2 valid, 1 malformed range -> 3 logical_reads, 2 reads
    mcpEvent('arw_read_batch', {
      requests: [
        { path: 'a.js', start: 1, end: 5 },
        { path: 'a.js', start: 10, end: 2 }, // invalid range
        { path: 'b.js', start: 1, end: 5, revision: 'invalid' }, // invalid revision
      ],
    }),
    // Non-read tool -> 0 logical_reads
    mcpEvent('arw_list_files', { path_prefix: 'src' }),
  ].join('\n');

  const { tools } = eventStats(lines);
  assert.equal(tools.length, 4);
  assert.equal(tools[0].logical_reads, 0);
  assert.equal(tools[1].logical_reads, 0);
  assert.equal(tools[2].logical_reads, 3);
  assert.equal(tools[2].reads.length, 1);
  assert.equal(tools[3].logical_reads, 0);

  // Verify attribution() does NOT mark incomplete_logs when a receipt has 1 single + 1 batch (mcp_calls = 2)
  const dir = tmpDir('arw-attr-batch-');
  const rev = path.join(dir, 'rev');
  const att = path.join(rev, 'attempts', 'T1-technical-1');
  fs.mkdirSync(att, { recursive: true });
  fs.writeFileSync(path.join(att, 'events.jsonl'), [
    mcpEvent('arw_read_lines', { path: 'x.java', start: 1, end: 10 }),
    mcpEvent('arw_read_batch', {
      requests: [
        { path: 'y.java', start: 1, end: 10 },
        { path: 'z.java', start: 1, end: 10 },
      ],
    }),
  ].join('\n'));
  fs.writeFileSync(path.join(rev, 'receipts.json'), JSON.stringify({
    'T1-technical': [{
      label: 'T1-technical',
      attempt: 1,
      mode: 'initial',
      at: '2026-12-16T00:00:00Z',
      mcp_calls: 2,
      usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 20 },
    }],
  }));
  const report = attribution(dir, rev);
  assert.equal(report.incomplete_logs, 0);
  const batchRow = report.tools.find((x) => x.name === 'arw_read_batch');
  assert.equal(batchRow.calls, 1);
  assert.equal(batchRow.logical_reads, 2);
});

test('red-team regressions: Codex status=failed excludes failed reads from logical/coverage metrics (P2-01) and Windows path aliases canonicalize (P2-03)', () => {
  // P2-01: real Codex JSONL records MCP errors via status:'failed' with result.content and NO isError field
  const codexFailedSingle = JSON.stringify({
    type: 'item.completed',
    item: {
      type: 'mcp_tool_call',
      server: 'arw_graph',
      tool: 'arw_read_lines',
      status: 'failed',
      arguments: { path: 'src/A.java', start: 1, end: 10 },
      result: { content: [{ type: 'text', text: 'File not found' }], structured_content: null },
      error: null,
    },
  });
  const codexFailedBatch = JSON.stringify({
    type: 'item.completed',
    item: {
      type: 'mcp_tool_call',
      server: 'arw_graph',
      tool: 'arw_read_batch',
      status: 'failed',
      arguments: { requests: [{ path: 'src/A.java', start: 1, end: 10 }] },
      result: { content: [], structured_content: null },
      error: null,
    },
  });
  const codexErrorObj = JSON.stringify({
    type: 'item.completed',
    item: {
      type: 'mcp_tool_call',
      server: 'arw_graph',
      tool: 'arw_read_batch',
      status: 'completed',
      arguments: { requests: [{ path: 'src/A.java', start: 1, end: 10 }] },
      result: null,
      error: { message: 'transport error' },
    },
  });

  const { tools: failedTools } = eventStats([codexFailedSingle, codexFailedBatch, codexErrorObj].join('\n'));
  assert.equal(failedTools.length, 3);
  assert.deepEqual(failedTools.map((x) => x.logical_reads), [0, 0, 0]);
  assert.deepEqual(failedTools.map((x) => x.reads.length), [0, 0, 0]);

  const sFail = toolSummary([
    { stage: 'Technical', tools: failedTools.slice(0, 2) },
    { stage: 'Free review', tools: failedTools.slice(1) },
  ]);
  assert.equal(sFail.cross_reads, 0);
  const bFail = sFail.tools.find((x) => x.name === 'arw_read_batch');
  assert.equal(bFail.calls, 3);
  assert.equal(bFail.logical_reads, 0);

  // P2-03: Windows backslash and ./ aliases map to the exact same canonical file hash without lowercasing
  const aliasLines = [
    mcpEvent('arw_read_batch', {
      requests: [
        { path: 'src/Foo.java', start: 1, end: 5 },
        { path: 'src\\Foo.java', start: 1, end: 5 },
        { path: './src/Foo.java', start: 3, end: 8 },
        { path: 'src/foo.java', start: 1, end: 5 }, // case-sensitive: distinct file in Git
      ],
    }),
  ].join('\n');
  const aliasQuote = { file: sha256(JSON.stringify(['', 'reviewed', 'src/Foo.java'])), start: 2, end: 4 };
  const sAlias = toolSummary([{ stage: 'Technical', tools: eventStats(aliasLines).tools }], [aliasQuote]);
  const bAlias = sAlias.tools[0];
  assert.equal(bAlias.logical_reads, 4);
  assert.equal(bAlias.repeated, 1); // src\Foo.java repeats src/Foo.java
  assert.equal(bAlias.overlap, 1); // ./src/Foo.java overlaps src/Foo.java
  assert.equal(bAlias.quoted_reads, 3); // all 3 canonical aliases hit quote; lowercase src/foo.java does not
});
