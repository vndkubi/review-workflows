'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { tmpDir, makeRepo } = require('./helpers');
const mcp = require('../src/lib/mcp-graph-server');
const compaction = require('../src/lib/mcp-compaction');
const prompts = require('../src/lib/prompts');

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] == null) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function makeBatchRepo() {
  const repo = makeRepo();
  const git = (args) => execFileSync('git', ['-C', repo.dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (rel, text) => {
    const full = path.join(repo.dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text, 'utf8');
  };

  // Base commit extra fixtures
  const utf8Base = [
    'Đơn hàng base line 1   ',
    '\tindented tab base',
    '',
    'λ emoji 🙂 "quoted" \\backslash\\',
    'base-only line 5',
  ].join('\n') + '\n';
  write('src/utf8.txt', utf8Base);
  write('src/crlf.txt', 'first crlf\r\nsecond crlf  \r\nthird crlf\r\n');
  const lines220 = Array.from({ length: 220 }, (_, i) => `line-${i + 1} value=${i * 3}`).join('\n') + '\n';
  write('src/long220.txt', lines220);
  const lines150 = Array.from({ length: 150 }, (_, i) => `exact-${i + 1}`).join('\n') + '\n';
  write('src/exact150.txt', lines150);
  // Large multibyte + JSON-escape-heavy file for 16 KiB & 32 KiB cap tests
  const heavyLines = Array.from({ length: 140 }, (_, i) =>
    `L${String(i + 1).padStart(3, '0')} "Đơn hàng" \\path\\to\\${i} 🙂🙂🙂 ` + 'x'.repeat(160),
  ).join('\n') + '\n';
  write('src/heavy.txt', heavyLines);
  // Single line > 16384 UTF-8 bytes
  write('src/huge-line.txt', 'ok-line-1\n' + 'Đ'.repeat(9000) + '\nok-line-3\n');
  // Single lines < 16384 raw bytes that exceed 32768 bytes after double-JSON escaping (P1-01)
  write('src/escape-heavy.txt', [
    '"'.repeat(8200),
    '\\'.repeat(8200),
    '\u0001'.repeat(5500),
  ].join('\n') + '\n');

  git(['add', '.']);
  git(['commit', '-m', 'batch base fixtures']);
  const base = git(['rev-parse', 'HEAD']);

  // Head commit updates utf8.txt so head !== base
  const utf8Head = [
    'Đơn hàng head line 1   ',
    '\tindented tab head',
    '',
    'λ emoji 🚀 "quoted" \\backslash\\',
    'head-only line 5',
    'head extra line 6',
  ].join('\n') + '\n';
  write('src/utf8.txt', utf8Head);
  git(['add', 'src/utf8.txt']);
  git(['commit', '-m', 'batch head fixtures']);
  const head = git(['rev-parse', 'HEAD']);

  return { dir: repo.dir, base, head };
}

function callRpc(handle, name, args, id = 1) {
  return handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
}

test('COPY rows outside the diff stay private through selected ranges and grep', () => {
  const {dir}=makeRepo();
  const git=(...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8'}).trim();
  const control='COPY items (id, title) FROM stdin;\n1\tORDINARY\n\\.\nSELECT 42;';
  const cases=[
    'COPY public.cards (id, cardholder_name) FROM stdin;\n1\tMARK',
    'copy cards ("cardHolderName", id) from STDIN WITH (FORMAT csv);\n"MARK",2',
    'COPY cards (\n id,\n cvv\n) FROM\n stdin;\nMARK\t000',
    'COPY cards FROM stdin;\nMARK\t000',
    'COPY cards (name_on_card) FROM stdin;\nMARK',
    control+'\nCOPY cards (id, pin_block) FROM stdin;\n2\tMARK'
  ];
  const samples=cases.map((body,i)=>{
    const marker='SYNTHETIC_ROW_'+i, name='archive'+i+'.sql';
    const raw=(body.replace('MARK',marker)+(i===4?'':'\n\\.\n'+control)).replace(/\n/g,'\r\n');
    fs.writeFileSync(path.join(dir,name),raw);
    git('add','--',name);
    return {marker,name,raw,n:body.split('\n').length};
  });
  git('commit','-qm','Synthetic archive');
  const base_sha=git('rev-parse','HEAD');
  fs.writeFileSync(path.join(dir,'other.txt'),'ordinary');
  git('add','--','other.txt');
  git('commit','-qm','Unrelated edit');
  const handle=mcp.createHandler({checkout:dir,base_sha,head_sha:git('rev-parse','HEAD')});
  const leaks=[];
  for(const {marker,name,raw,n} of samples){
    const req={path:name,start:n,end:n};
    const rpc=(tool,args)=>callRpc(handle,tool,args).result.content[0].text;
    const prompt=require('../src/lib/payment-data').paymentRequest({prompt:raw}).prompt;
    assert.equal(prompt.split('\r\n').length,raw.split('\r\n').length);
    if(raw.includes('ORDINARY')) assert.ok(prompt.includes(control.replace(/\n/g,'\r\n')));
    const views={prompt,single:rpc('arw_read_lines',req),batch:rpc('arw_read_batch',{requests:[req]}),
      grep:rpc('arw_scoped_grep',{pattern:marker})};
    for(const [kind,text] of Object.entries(views)){
      if(text.includes(marker)||!text.includes('[REDACTED:payment]')) leaks.push(name+' '+kind);
    }
  }
  assert.deepEqual(leaks,[]);
});

test('payment labels outside a diff protect both revisions and numbered aliases', () => {
  const {dir}=makeBatchRepo(), name='rows.csv', clean='unrelated.txt';
  const git=(...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8'}).trim();
  function revision(marker) {
    fs.writeFileSync(path.join(dir,name),'cardholder_name,cvv\n'+'TEST,000\n'.repeat(8)+marker+',000\n');
    fs.writeFileSync(path.join(dir,clean),'ordinary '+marker.slice(-1)+'\n');
    git('add','--',name,clean);
    git('commit','-qm','Synthetic rows');
    return git('rev-parse','HEAD');
  }
  const base=revision('SYNTHETIC_A'), head=revision('SYNTHETIC_B');
  const patch=git('diff','-U1',base,head)+'\n';
  assert.ok(!patch.includes('cardholder_name'));
  const file=path.join(dir,'frozen.patch');
  fs.writeFileSync(file,patch);
  const manifest={checkout:dir,head_sha:head,base_sha:base,patch_file:file,reviewer_diffs:true};
  const h=mcp.createHandler(manifest);
  const get=(handler,p)=>callRpc(handler,'arw_diff_hunk',{path:p}).result.content[0].text;
  const batch=p=>callRpc(h,'arw_diff_batch',{items:[{path:p}]}).result.content[0].text;
  const numbered=require('../src/lib/numbered-patch');
  const sources={code:(p,r)=>git('show',(r==='base'?base:head)+':'+p).split('\n')};
  const prepare=(p,src=sources)=>numbered.prepare(patch,{covers:['file:'+p]},[p],undefined,null,src);
  const table=prepare(name);
  const sent={single:get(h,name),batch:batch(name),numbered:table?.text||''};
  const filter=s=>require('../src/lib/payment-data').paymentRequest({prompt:s}).prompt;
  assert.deepEqual(Object.keys(sent).filter(k=>filter(sent[k]).includes('SYNTHETIC_')),[]);
  assert.equal(table,null);
  assert.match(sent.single,/REDACTED:payment/);
  assert.match(sent.batch,/REDACTED:payment/);
  assert.match(get(h,clean),/ordinary B/);
  assert.match(batch(clean),/ordinary B/);
  assert.match(prepare(clean).text,/ordinary B/);
  assert.equal(prepare(clean,{code:()=>null}),null);
  for(const side of ['base','reviewed']) {
    let blocked=0;
    const verify={code(p,r) {
      const lines=sources.code(p,r);
      return r===side ? [...lines, 'cardholder_name,cvv','TEST,000'] : lines;
    },onWithheld(){blocked++;}};
    assert.equal(numbered.prepare(patch,{covers:['file:'+clean]},[clean],undefined,verify,verify),null);
    assert.equal(blocked,1);
  }
  assert.equal(prepare(clean,{code:()=>['unrelated']}),null);
  assert.match(callRpc(h,'arw_diff_batch',{items:[{path:name,offset:4}]}).result.content[0].text,/coverage gap/);
  assert.match(get(mcp.createHandler({...manifest,checkout:null}),name),/coverage gap/);
  assert.equal(fs.readFileSync(file,'utf8'),patch);
});

test('payment labels outside a selected range still protect the value', () => {
  const {dir,head} = makeBatchRepo();
  const name = 'rows.csv';
  const marker = 'SYNTHETIC_ONLY';
  const lines = ['cardholder_name,cvv',marker+',000','', 'clean_reference', '', '', '', 'invoke();'];
  fs.writeFileSync(path.join(dir,name), lines.join('\r\n')+'\r\n');
  const git = (...args) => execFileSync('git',['-C',dir,...args],{encoding:'utf8'}).trim();
  git('add','--',name);
  git('commit','-qm','Synthetic rows');
  const source={checkout:dir,base_sha:head,head_sha:git('rev-parse','HEAD')};
  const handle=mcp.createHandler({...source,reviewer_study:'B7.5'});
  const req={path:name,start:2,end:2};
  const unit={kind:'technical',roles:['technical'],covers:['file:'+name],
    impacts:[{id:'C1',from:{path:name,line:8},to:{path:name}}]};
  const send=prompt=>require('../src/lib/payment-data').paymentRequest({prompt}).prompt;
  const snippets={
    head:send(prompts.codeAtHead({source},name+':2',{window:0}).join('\n')),
    caller:send(prompts.buildUnitDossier(dir,{source},unit,'technical',[])),
    single:callRpc(handle,'arw_read_lines',req).result.content[0].text,
    batch:callRpc(handle,'arw_read_batch',{requests:[req]}).result.content[0].text,
    grep:callRpc(handle,'arw_scoped_grep',{pattern:marker}).result.content[0].text,
  };
  assert.deepEqual(Object.keys(snippets).filter(k=>snippets[k].includes(marker)),[]);
  for(const s of Object.values(snippets)) assert.match(s,/REDACTED:payment/);
  assert.match(snippets.caller,/8\| invoke/);
  const history=callRpc(handle,'arw_read_history',req).result.content[0].text;
  assert.deepEqual(JSON.parse(history).read,[]);
  assert.match(callRpc(handle,'arw_scoped_grep',{pattern:'invoke',context_lines:1}).result.content[0].text,/rows.csv-7-/);
  const clean=callRpc(handle,'arw_read_lines',{path:name,start:4,end:4}).result;
  assert.match(clean.content[0].text,/clean_reference/);
  assert.match(callRpc(handle,'arw_scoped_grep',{pattern:'clean_reference'}).result.content[0].text,/rows.csv:4:clean_reference/);
  assert.match(callRpc(handle,'arw_scoped_grep',{pattern:'clean_reference',context_lines:2}).result.content[0].text,/REDACTED:payment/);
});

test('single and batch reads withhold payment fields before the MCP response', () => {
  const {dir,head} = makeBatchRepo();
  const pan = '4111'.padEnd(16, '1');
  fs.writeFileSync(path.join(dir,'payment.txt'), JSON.stringify({pan,cvv:'369',cardholderName:'SAMPLE PERSON'}) + '\n');
  const git = (...args) => execFileSync('git', ['-C',dir,...args], {encoding:'utf8'}).trim();
  git('add','--','payment.txt');
  git('commit','-qm','Synthetic payment fixture');
  const handle = mcp.createHandler({checkout:dir,base_sha:head,head_sha:git('rev-parse','HEAD')});
  const req = {path:'payment.txt',start:1,end:1};
  for (const result of [
    callRpc(handle,'arw_read_lines',req).result,
    callRpc(handle,'arw_read_batch',{requests:[req]}).result,
  ]) {
    const text = result.content[0].text;
    assert.equal(result.isError, true);
    assert.match(text,/REDACTED:payment/);
    for (const v of [pan,'369','SAMPLE PERSON']) assert.ok(!text.includes(v));
  }
});

test('1. batch_registration_and_prompt_routing: registers 9 read-only tools with strict schema and MCP-only prompt routing', () => {
  assert.equal(mcp.TOOLS.length, 9);
  const handle = mcp.createHandler({});
  const listed = handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  assert.equal(listed.length, 9);
  for (const t of listed) {
    assert.deepEqual(t.annotations, mcp.READ_ONLY_ANNOTATIONS);
    assert.equal(t.annotations.readOnlyHint, true);
  }
  const batchTool = listed.find((t) => t.name === 'arw_read_batch');
  assert.ok(batchTool, 'arw_read_batch must be registered');
  assert.equal(batchTool.inputSchema.additionalProperties, false);
  assert.deepEqual(batchTool.inputSchema.required, ['requests']);
  assert.equal(batchTool.inputSchema.properties.requests.minItems, 1);
  assert.equal(batchTool.inputSchema.properties.requests.maxItems, 4);
  assert.equal(batchTool.inputSchema.properties.requests.items.additionalProperties, false);
  assert.deepEqual(batchTool.inputSchema.properties.requests.items.required, ['path', 'start', 'end']);
  assert.deepEqual(batchTool.inputSchema.properties.requests.items.properties.revision.enum, ['head', 'base']);

  withEnv({ ARW_GRAPH_MCP: 'on', ARW_EXECUTOR: 'codex' }, () => {
    const rules = prompts.globalRules();
    assert.match(rules, /arw_read_batch/);
    assert.match(rules, /2.?4 independent ranges/i);
    assert.match(rules, /arw_read_lines/);
  });
  withEnv({ ARW_GRAPH_MCP: 'off', ARW_EXECUTOR: 'codex' }, () => {
    const rules = prompts.globalRules();
    assert.doesNotMatch(rules, /arw_read_batch/);
  });
});

test('2. batch_single_exact_line_parity: strict text equality with arw_read_lines across revisions, UTF-8, CRLF, tabs, blanks, padding', () => {
  const { dir, base, head } = makeBatchRepo();
  const handle = mcp.createHandler({ checkout: dir, base_sha: base, head_sha: head });

  const cases = [
    { path: 'src/utf8.txt', start: 1, end: 6 },
    { path: 'src/utf8.txt', start: 1, end: 6, revision: 'head' },
    { path: 'src/utf8.txt', start: 1, end: 5, revision: 'base' },
    { path: 'src/crlf.txt', start: 1, end: 3 },
    { path: 'src/long220.txt', start: 1, end: 9 },
    { path: 'src/long220.txt', start: 8, end: 12 },
    { path: 'src/long220.txt', start: 95, end: 105 },
  ];

  for (const c of cases) {
    const single = callRpc(handle, 'arw_read_lines', c).result;
    assert.ok(!single.isError, `single failed for ${JSON.stringify(c)}`);
    const batch = callRpc(handle, 'arw_read_batch', { requests: [c] }).result;
    assert.ok(!batch.isError, `batch failed for ${JSON.stringify(c)}`);
    const parsed = JSON.parse(batch.content[0].text);
    assert.equal(parsed.results.length, 1);
    assert.equal(parsed.results[0].index, 0);
    assert.equal(parsed.results[0].status, 'OK');
    assert.strictEqual(parsed.results[0].text, single.content[0].text);
  }

  // Same path at head and base in one batch must stay strictly independent (no cross-revision merge/dedup)
  const mixedRev = callRpc(handle, 'arw_read_batch', {
    requests: [
      { path: 'src/utf8.txt', start: 1, end: 6, revision: 'head' },
      { path: 'src/utf8.txt', start: 1, end: 5, revision: 'base' },
    ],
  }).result;
  assert.ok(!mixedRev.isError);
  const mr = JSON.parse(mixedRev.content[0].text).results;
  assert.equal(mr.length, 2);
  assert.match(mr[0].text, /\(head\)/);
  assert.match(mr[0].text, /head line 1/);
  assert.match(mr[1].text, /\(base\)/);
  assert.match(mr[1].text, /base line 1/);
  assert.notEqual(mr[0].text, mr[1].text);
});

test('3. batch_rejects_invalid_envelope: rejects null, non-array, empty, >4 items, extra keys before Git I/O; accepts 1 and 4', () => {
  const { dir, base, head } = makeBatchRepo();
  // Use a non-existent checkout path to prove envelope validation fails BEFORE any Git I/O
  const noGitHandle = mcp.createHandler({ checkout: path.join(tmpDir('arw-no-git-'), 'missing'), base_sha: base, head_sha: head });
  const req = { path: 'src/utf8.txt', start: 1, end: 2 };
  const invalidEnvelopes = [
    null,
    {},
    { requests: null },
    { requests: 'src/utf8.txt' },
    { requests: {} },
    { requests: [] },
    { requests: [req, req, req, req, req] },
    { requests: [req], repo: 'other/repo' },
  ];
  for (const args of invalidEnvelopes) {
    const res = callRpc(noGitHandle, 'arw_read_batch', args).result;
    assert.equal(res.isError, true, `expected isError for ${JSON.stringify(args)}`);
  }

  const handle = mcp.createHandler({ checkout: dir, base_sha: base, head_sha: head });
  const one = callRpc(handle, 'arw_read_batch', { requests: [req] }).result;
  assert.ok(!one.isError);
  assert.equal(JSON.parse(one.content[0].text).results.length, 1);

  const four = callRpc(handle, 'arw_read_batch', { requests: [req, req, req, req] }).result;
  assert.ok(!four.isError);
  assert.equal(JSON.parse(four.content[0].text).results.length, 4);
});

test('4. batch_isolates_item_errors: preserves order and valid results alongside traversal, missing file, bad revision, bad range, repo override', () => {
  const { dir, base, head } = makeBatchRepo();
  const handle = mcp.createHandler({ checkout: dir, base_sha: base, head_sha: head });

  const res1 = callRpc(handle, 'arw_read_batch', {
    requests: [
      { path: 'src/utf8.txt', start: 1, end: 2 },
      { path: '../secret.txt', start: 1, end: 5 },
      { path: 'src/does-not-exist.java', start: 1, end: 5 },
      { path: 'src/utf8.txt', start: 1, end: 2, revision: 'main' },
    ],
  }).result;
  assert.ok(!res1.isError);
  const r1 = JSON.parse(res1.content[0].text).results;
  assert.equal(r1.length, 4);
  assert.deepEqual(r1.map((x) => x.index), [0, 1, 2, 3]);
  assert.equal(r1[0].status, 'OK');
  assert.match(r1[0].text, /Đơn hàng head line 1/);
  assert.equal(r1[1].status, 'ERROR');
  assert.equal(r1[1].error, 'INVALID_PATH');
  assert.equal(r1[2].status, 'ERROR');
  assert.equal(r1[2].error, 'FILE_NOT_FOUND');
  assert.equal(r1[3].status, 'ERROR');
  assert.equal(r1[3].error, 'INVALID_REVISION');

  const res2 = callRpc(handle, 'arw_read_batch', {
    requests: [
      { path: 'src/crlf.txt', start: 1, end: 2 },
      { path: 'src/crlf.txt', start: 5, end: 2 },
      { path: 'src/crlf.txt', start: 0, end: 2 },
      { path: 'src/crlf.txt', start: 1, end: 2, repo: 'other/repo' },
    ],
  }).result;
  assert.ok(!res2.isError);
  const r2 = JSON.parse(res2.content[0].text).results;
  assert.equal(r2.length, 4);
  assert.equal(r2[0].status, 'OK');
  assert.equal(r2[1].status, 'ERROR');
  assert.equal(r2[1].error, 'INVALID_RANGE');
  assert.equal(r2[2].status, 'ERROR');
  assert.equal(r2[2].error, 'INVALID_RANGE');
  assert.equal(r2[3].status, 'ERROR');
  assert.equal(r2[3].error, 'INVALID_REQUEST');
});

test('5. batch_enforces_range_and_utf8_caps: 150-line cap, 16 KiB UTF-8 complete-line cap, LINE_TOO_LARGE, natural EOF=OK', () => {
  const { dir, base, head } = makeBatchRepo();
  const handle = mcp.createHandler({ checkout: dir, base_sha: base, head_sha: head });

  // Direct pure readRange() contract check
  assert.equal(typeof mcp.readRange, 'function', 'readRange must be exported for unit tests');
  const pure151 = mcp.readRange({
    path: 'src/long220.txt',
    revision: 'head',
    start: 1,
    end: 151,
    content: Array.from({ length: 220 }, (_, i) => `row-${i + 1}`).join('\n') + '\n',
    strictRange: true,
  });
  assert.equal(pure151.status, 'TRUNCATED');
  assert.equal(pure151.start, 1);
  assert.equal(pure151.end, 150);
  assert.equal(pure151.next_start, 151);

  // Batch check: 151 on 220 -> TRUNCATED next_start=151; 151 on 150 -> natural EOF OK; heavy UTF-8 -> <=16384 bytes complete lines; huge single line -> LINE_TOO_LARGE
  const res = callRpc(handle, 'arw_read_batch', {
    requests: [
      { path: 'src/long220.txt', start: 1, end: 151 },
      { path: 'src/exact150.txt', start: 1, end: 151 },
      { path: 'src/heavy.txt', start: 1, end: 140 },
      { path: 'src/huge-line.txt', start: 2, end: 2 },
    ],
  }).result;
  assert.ok(!res.isError);
  const items = JSON.parse(res.content[0].text).results;

  assert.equal(items[0].status, 'TRUNCATED');
  assert.equal(items[0].next_start, 151);
  assert.match(items[0].text, /^src\/long220\.txt \(head\) lines 1-150 of 220:\n/);

  assert.equal(items[1].status, 'OK');
  assert.equal(items[1].next_start, undefined);
  assert.match(items[1].text, /^src\/exact150\.txt \(head\) lines 1-150 of 150:\n/);

  assert.equal(items[2].status, 'TRUNCATED');
  assert.ok(Buffer.byteLength(items[2].text, 'utf8') <= 16384);
  assert.doesNotMatch(items[2].text, /truncated at \d+ chars/);
  const hm = /^src\/heavy\.txt \(head\) lines 1-(\d+) of 140:\n/.exec(items[2].text);
  assert.ok(hm, 'recomputed header must match actual delivered lines');
  const deliveredEnd = Number(hm[1]);
  assert.equal(items[2].text.split('\n').length - 1, deliveredEnd);
  assert.equal(items[2].next_start, deliveredEnd + 1);

  // arw_read_lines must have exact parity with readRange on heavy UTF-8 file and LINE_TOO_LARGE
  const singleHeavy = callRpc(handle, 'arw_read_lines', { path: 'src/heavy.txt', start: 1, end: 140 }).result;
  assert.ok(!singleHeavy.isError);
  assert.ok(Buffer.byteLength(singleHeavy.content[0].text, 'utf8') <= 16384);
  assert.strictEqual(singleHeavy.content[0].text, items[2].text);

  assert.equal(items[3].status, 'ERROR');
  assert.equal(items[3].error, 'LINE_TOO_LARGE');
  const singleHuge = callRpc(handle, 'arw_read_lines', { path: 'src/huge-line.txt', start: 2, end: 2 }).result;
  assert.equal(singleHuge.isError, true);
});

test('6. batch_enforces_serialized_32k_budget: keeps full JSON-RPC reply <= 32768 UTF-8 bytes and next_start retries reconstruct 100% of lines without gaps or duplicates', () => {
  const { dir, base, head } = makeBatchRepo();
  const handle = mcp.createHandler({ checkout: dir, base_sha: base, head_sha: head });

  const initialRequests = [
    { path: 'src/heavy.txt', start: 1, end: 60 },
    { path: 'src/heavy.txt', start: 61, end: 120 },
    { path: 'src/heavy.txt', start: 1, end: 50 },
    { path: 'src/heavy.txt', start: 81, end: 140 },
  ];

  // First call must fit <= 32768 serialized JSON-RPC bytes, parse cleanly, return 4 results, and emit 0-line TRUNCATED when budget exhausted
  const rpc1 = callRpc(handle, 'arw_read_batch', { requests: initialRequests }, 42);
  assert.ok(!rpc1.result.isError);
  assert.ok(Buffer.byteLength(JSON.stringify(rpc1), 'utf8') <= 32768, 'full serialized JSON-RPC envelope must be <= 32768 bytes');
  const batch1 = JSON.parse(rpc1.result.content[0].text);
  assert.equal(batch1.results.length, 4);
  assert.deepEqual(batch1.results.map((r) => r.index), [0, 1, 2, 3]);
  assert.ok(batch1.results.some((r) => r.status === 'TRUNCATED'), 'expected truncation under 32 KiB cap');
  // Item 3 must still be present (either partial or 0-line truncated with next_start=81)
  assert.equal(batch1.results[3].status, 'TRUNCATED');
  if (batch1.results[3].text === '') {
    assert.equal(batch1.results[3].next_start, 81);
  }

  // Retry loop using next_start until every requested range finishes OK -> prove 0 gaps, 0 duplicates
  const collected = initialRequests.map(() => []);
  let pending = initialRequests.map((req, origIdx) => ({ origIdx, ...req }));
  let rounds = 0;
  while (pending.length > 0) {
    rounds++;
    assert.ok(rounds <= 20, 'retry loop must terminate quickly');
    const rpc = callRpc(handle, 'arw_read_batch', {
      requests: pending.map(({ path: p, start, end }) => ({ path: p, start, end })),
    }, 100 + rounds);
    assert.ok(!rpc.result.isError);
    assert.ok(Buffer.byteLength(JSON.stringify(rpc), 'utf8') <= 32768);
    const { results } = JSON.parse(rpc.result.content[0].text);
    assert.equal(results.length, pending.length);
    const nextPending = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const job = pending[i];
      if (r.text) {
        const rows = r.text.split('\n').slice(1);
        for (const row of rows) {
          const m = /^\s*(\d+)\| (.*)$/.exec(row);
          assert.ok(m, `unexpected row format: ${row}`);
          collected[job.origIdx].push({ num: Number(m[1]), line: m[2] });
        }
      }
      if (r.status === 'TRUNCATED') {
        assert.ok(Number.isInteger(r.next_start) && r.next_start >= job.start);
        nextPending.push({ ...job, start: r.next_start });
      } else {
        assert.equal(r.status, 'OK');
      }
    }
    pending = nextPending;
  }

  const rawFileLines = fs.readFileSync(path.join(dir, 'src/heavy.txt'), 'utf8').replace(/\n$/, '').split('\n');
  for (let idx = 0; idx < initialRequests.length; idx++) {
    const req = initialRequests[idx];
    const got = collected[idx];
    const expectedNums = Array.from({ length: req.end - req.start + 1 }, (_, k) => req.start + k);
    assert.deepEqual(got.map((x) => x.num), expectedNums, `range ${idx} line numbers must have 0 gaps and 0 duplicates`);
    for (const row of got) {
      assert.strictEqual(row.line, rawFileLines[row.num - 1]);
    }
  }

  // Boundary condition (P1-02): oversized JSON-RPC id returns JSON-RPC -32600 with id:null and <= 32768 serialized bytes
  const hugeIdRpc = callRpc(handle, 'arw_read_batch', { requests: [{ path: 'src/utf8.txt', start: 1, end: 2 }] }, 'x'.repeat(33000));
  assert.equal(hugeIdRpc.id, null);
  assert.equal(hugeIdRpc.error.code, -32600);
  assert.ok(Buffer.byteLength(JSON.stringify(hugeIdRpc), 'utf8') <= 32768);
});

test('6b. red-team regressions: escape-heavy single line returns terminal LINE_TOO_LARGE (P1-01) and start > EOF returns OUT_OF_RANGE (P2-02)', () => {
  const { dir, base, head } = makeBatchRepo();
  for (const flag of ['off', 'both']) {
    const handle = mcp.createHandler({ checkout: dir, base_sha: base, head_sha: head, mcp_compaction: flag });
    // P1-01: quotes, backslashes, and control characters that fit 16 KiB raw but exceed 32 KiB after double-JSON escaping
    for (const lineNo of [1, 2, 3]) {
      const rpc = callRpc(handle, 'arw_read_batch', {
        requests: [{ path: 'src/escape-heavy.txt', start: lineNo, end: lineNo }],
      }, lineNo);
      assert.ok(!rpc.result.isError);
      assert.ok(Buffer.byteLength(JSON.stringify(rpc), 'utf8') <= 32768);
      const item = JSON.parse(rpc.result.content[0].text).results[0];
      assert.equal(item.status, 'ERROR', `line ${lineNo} under mode=${flag} must terminate with ERROR, not infinite TRUNCATED`);
      assert.equal(item.error, 'LINE_TOO_LARGE');
    }

    // P2-02: start > total_lines must return terminal OUT_OF_RANGE even when preceding items fill the 32 KiB budget
    const rpcEof = callRpc(handle, 'arw_read_batch', {
      requests: [
        { path: 'src/heavy.txt', start: 1, end: 80 },
        { path: 'src/heavy.txt', start: 61, end: 140 },
        { path: 'src/utf8.txt', start: 999, end: 999 },
      ],
    }, 99);
    assert.ok(!rpcEof.result.isError);
    assert.ok(Buffer.byteLength(JSON.stringify(rpcEof), 'utf8') <= 32768);
    const eofItems = JSON.parse(rpcEof.result.content[0].text).results;
    assert.equal(eofItems[2].status, 'ERROR');
    assert.equal(eofItems[2].error, 'OUT_OF_RANGE');
  }
});

test('7. batch_compaction_roundtrip: honors off/grep/read/both modes, decodes each item losslessly, skips errors, records 1 batch stat without leaking source', () => {
  const { dir, base, head } = makeBatchRepo();
  const baseManifest = { checkout: dir, base_sha: base, head_sha: head };
  const batchArgs = {
    requests: [
      { path: 'src/long220.txt', start: 1, end: 110 },
      { path: 'src/utf8.txt', start: 1, end: 3 },
      { path: '../secret.txt', start: 1, end: 5 },
      { path: 'src/exact150.txt', start: 1, end: 120 },
    ],
  };

  const plainHandler = mcp.createHandler(baseManifest);
  const plainRpc = callRpc(plainHandler, 'arw_read_batch', batchArgs);
  assert.ok(!plainRpc.result.isError);
  const plainResults = JSON.parse(plainRpc.result.content[0].text).results;

  for (const flag of ['off', 'grep', 'read', 'both']) {
    const stats = {};
    const handler = mcp.createHandler({ ...baseManifest, mcp_compaction: flag }, stats);
    const rpc = callRpc(handler, 'arw_read_batch', batchArgs);
    assert.ok(!rpc.result.isError);
    assert.ok(Buffer.byteLength(JSON.stringify(rpc), 'utf8') <= 32768);
    const results = JSON.parse(rpc.result.content[0].text).results;
    assert.equal(results.length, 4);

    // Error item never compacted
    assert.deepEqual(results[2], plainResults[2]);

    if (flag === 'read' || flag === 'both') {
      // Compacted items decode to exact plain text
      for (const idx of [0, 3]) {
        assert.match(results[idx].text.split('\n')[0], / \[N\|code\]$/);
        assert.strictEqual(compaction.decode({ format: 'numbered', text: results[idx].text }), plainResults[idx].text);
      }
      // Short item stays original (no_savings)
      assert.strictEqual(results[1].text, plainResults[1].text);
      // Recorded once under arw_read_batch, never double-counted under arw_read_lines
      assert.equal(stats.arw_read_lines, undefined);
      assert.equal(stats.arw_read_batch.calls, 1);
      assert.ok(stats.arw_read_batch.sent_bytes < stats.arw_read_batch.original_bytes);
      assert.ok(!JSON.stringify(stats).includes('long220'));
      assert.ok(!JSON.stringify(stats).includes('secret'));
    } else {
      assert.deepEqual(results, plainResults);
      assert.equal(stats.arw_read_batch, undefined);
    }
  }

  // Budget-constrained batch under compaction: stays <= 32768 serialized bytes and decodes every delivered line cleanly
  const compactStats = {};
  const compactHandler = mcp.createHandler({ ...baseManifest, mcp_compaction: 'both' }, compactStats);
  const tightRpc = callRpc(compactHandler, 'arw_read_batch', {
    requests: [
      { path: 'src/heavy.txt', start: 1, end: 80 },
      { path: 'src/heavy.txt', start: 81, end: 140 },
      { path: 'src/long220.txt', start: 1, end: 120 },
      { path: 'src/exact150.txt', start: 1, end: 120 },
    ],
  });
  assert.ok(!tightRpc.result.isError);
  assert.ok(Buffer.byteLength(JSON.stringify(tightRpc), 'utf8') <= 32768);
  const tightResults = JSON.parse(tightRpc.result.content[0].text).results;
  for (const r of tightResults) {
    if (r.text && r.text.split('\n')[0].endsWith(' [N|code]')) {
      const decoded = compaction.decode({ format: 'numbered', text: r.text });
      assert.match(decoded.split('\n')[0], / lines \d+-\d+ of \d+:$/);
    }
  }
  assert.equal(compactStats.arw_read_batch.calls, 1);
});
