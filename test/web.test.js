'use strict';
// Dashboard server: request guards and the ticket/gate endpoints. No model
// calls: the ticket below has an explicit acceptance-criteria section.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, scriptedExecutor, makeRepo } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-web-runs-');
// Never touch the real .env / repos.json from tests.
process.env.ARW_ENV_FILE = path.join(tmpDir('arw-web-env-'), '.env');
process.env.ARW_REPOS_FILE = path.join(tmpDir('arw-web-repos-'), 'repos.json');
process.env.ARW_EVAL_DIR = tmpDir('arw-web-evals-');

const { createServer } = require('../src/web/server');

test('lightweight requirements are readable before any decision table exists', () => {
  const { ticketDetail, listRuns } = require('../src/web/data');
  const key = 'READ-522', dir = path.join(process.env.ARW_RUNS_DIR,'tickets',key);
  const req = {ticket:key,items:[{id:'AC1',then:'Keep the old address.'}]};
  const state = { requirements:{status:'EXECUTED_PASS',items:1}, spec:{status:'SKIPPED',mode:'lightweight',items:1} };
  const save = (name, data) => fs.writeFileSync(path.join(dir,name),JSON.stringify(data));
  const row = () => listRuns().tickets.find(t=>t.key===key);
  try {
    fs.mkdirSync(dir,{recursive:true});
    save('run.json',{stages:state});
    save('requirements.json',req);
    assert.notEqual(row().state,'LIGHTWEIGHT_READY');
    fs.writeFileSync(path.join(dir,'spec-lightweight.md'),'# Lightweight spec');
    assert.equal(row().state,'LIGHTWEIGHT_READY');
    assert.equal(row().items,1);
    const ticket = ticketDetail(key);
    assert.equal(ticket.state,row().state);
    assert.equal(ticket.spec,null);
    assert.equal(ticket.spec_version,null);
    assert.equal(ticket.requirements_version,require('../src/lib/util').sha256Value(req));
    save('requirements.json',{...req,items:[{id:'AC1',then:'Keep the new address.'}]});
    assert.notEqual(ticketDetail(key).requirements_version,ticket.requirements_version);
    assert.equal(ticket.requirements.items[0].then,'Keep the old address.');
    save('requirements.json',req);
    assert.equal(ticket.gates.SPEC.valid,false);
    // A damaged extraction must not take the whole review inbox down.
    fs.writeFileSync(path.join(dir,'requirements.json'), '{"items":[');
    assert.equal(row().state,'REQUIREMENTS_UNAVAILABLE');
    assert.equal(row().items,0);
    assert.equal(ticketDetail(key).state,row().state);
    assert.equal(ticketDetail(key).requirements,null);
    assert.equal(ticketDetail(key).requirements_version,null);
    for (const invalid of [{items:[null]}, {items:[{}]}, {...req,ticket:'OTHER-9'}]) {
      save('requirements.json',invalid);
      assert.equal(row().state,'REQUIREMENTS_UNAVAILABLE');
      assert.equal(ticketDetail(key).requirements,null);
    }
    save('requirements.json',req);
    assert.equal(row().state,'LIGHTWEIGHT_READY');
    save('requirements.json',{...req,items:[]});
    assert.notEqual(row().state,'LIGHTWEIGHT_READY');
    assert.notEqual(ticketDetail(key).state,'LIGHTWEIGHT_READY');
    save('requirements.json',req);
    save('run.json',{stages:{...state,requirements:{status:'EXECUTED_FAIL'}}});
    assert.match(row().state,/FAIL/);
    save('run.json',{stages:state});
    fs.unlinkSync(path.join(dir,'spec-lightweight.md'));
    assert.notEqual(row().state,'LIGHTWEIGHT_READY');
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('SPEC citations stay with the exact recorded answer and its accepted packet', () => {
  const { prDetail } = require('../src/web/data');
  const { sha256, sha256Value } = require('../src/lib/util');
  const { validationDigest, packetHashes } = require('../src/lib/artifacts');
  const id = 'acme__store__219', dir = path.join(process.env.ARW_RUNS_DIR,'prs',id);
  const items = JSON.stringify([{id:'I1',kind:'ac',text:'Show the previous price.'}]);
  const body = {inputs:[{id:'review-items',snapshot:'inputs/review-items.txt',kind:'requirement',sha256:sha256(items)}]};
  const digest = sha256Value(body), pointer = {context_id:digest.slice(0,16),context_digest:digest};
  const rev = path.join(dir,'review','revisions',pointer.context_id);
  const jobs = ['business','technical','business'].map((role,i)=>({unit_id:i === 2 ? 'B2' : 'B1',role,status:'EXECUTED_PASS'}));
  const notes = jobs.map(({unit_id, role})=>({unit_id, role, note:'Price checked', verdict:'pass'}));
  const validation = {...pointer,status:'EXECUTED_PASS',findings:[],jobs,items:[
    {id:'I1',kind:'ac',result:'pass',verdicts:notes}],gaps:[],usage:{}};
  const write = (f, data) => fs.writeFileSync(path.join(rev,f),typeof data==='string'?data:JSON.stringify(data));
  const bind = () => {
    validation.artifacts={packets:packetHashes(dir,pointer.context_id,jobs)};
    write('validation.json',validation);
    fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify({identity:{repo:'acme/store',pr:219},phases:{},
      validation_sha256:validationDigest(validation)}));
  };
  const details = (view='spec') => prDetail(id,view);
  const read = () => details().items[0].verdicts;
  try {
    for (const name of ['inputs','packets/business','packets/technical']) fs.mkdirSync(path.join(rev,name),{recursive:true});
    fs.writeFileSync(path.join(dir,'review/context.json'),JSON.stringify(pointer));
    write('context.json',{...body,...pointer});
    write('inputs/review-items.txt',items);
    const packets = jobs.map(({unit_id,role},i)=>({unit_id,role,...pointer,findings:[],item_verdicts:[
      {item:'I1',verdict:'pass',note:'Price checked',evidence:[{kind:'code',path:'price.js',
        revision:i===2?'base':'reviewed',start_line:i+1,end_line:i+1,quote:'read('+i+')'}]}]}));
    for (const packet of packets) write('packets/'+packet.role+'/'+packet.unit_id+'.json',packet);
    bind();
    assert.deepEqual(read().map(v=>v.evidence),packets.map(p=>p.item_verdicts[0].evidence));
    assert.deepEqual(details().validation.items[0].verdicts,notes);
    for (const view of ['summary','findings','common']) assert.deepEqual(details(view).items[0].verdicts, notes);
    const file = 'packets/business/B1.json';
    const request = {...packets[0],recommendation:'needs_investigation',summary:'Check the fallback.'};
    write(file,request);
    bind();
    assert.deepEqual(details('summary').investigations, [{unit_id:'B1',role:'business',summary:request.summary}]);
    for (const change of [{role:'technical'},{unit_id:'B2'},{context_digest:'other'}]) {
      write(file,{...request,...change});
      bind();
      assert.equal(details('summary').investigations,null);
    }
    write(file,request);
    bind();
    write(file,{...request,summary:'Untrusted'});
    assert.equal(details('summary').investigations,null);
    write(file,packets[0]);
    bind();
    assert.deepEqual(details('summary').investigations,[]);
    write(file,{...packets[0],item_verdicts:packets[1].item_verdicts});
    assert.deepEqual(read(),notes);
    assert.ok(details().reviewSpec.citationsUnavailable);
    write(file,'{');
    assert.deepEqual(read(),notes);
    assert.ok(details().reviewSpec.citationsUnavailable);
    write(file,packets[0]);
    write('validation.json',{...validation,complete:false});
    assert.deepEqual(read(),notes);
    bind();
    const answer=packets[0].item_verdicts[0];
    for(const change of [{unit_id:'B2'},{role:'technical'},{context_digest:'stale'},
      {item_verdicts:[answer,answer]}, {item_verdicts:[{...answer,item:'I2'}]},
      {item_verdicts:[{...answer,before:{status:'new',text:'Different account'}}]},
      {item_verdicts:[{...answer,note:'Other answer'}]}, {item_verdicts:[{...answer,verdict:'fail'}]}]) {
      write(file,{...packets[0],...change});
      bind();
      const [first,second]=read();
      assert.equal(first.evidence,null);
      assert.deepEqual(second.evidence,packets[1].item_verdicts[0].evidence);
    }
    write(file,packets[0]);
    bind();
    const finding = { id:'B1-business-F1', severity:'P3', title:'Price', items:['I1'], evidence:[] };
    Object.assign(validation, { complete:true, drift:[], findings:[{
      id:finding.id, severity:finding.severity, title:finding.title, unit_id:'B1', role:'business',
    }] });
    const linked = () => details().items[0].findingIds;
    const saveFinding = (f, change = {}) => {
      write(file, { ...packets[0], findings:[f], ...change });
      bind();
    };
    saveFinding(finding);
    assert.deepEqual(linked(), [finding.id]);
    assert.equal(details('summary').items[0].findingIds, undefined);
    write(file, packets[0]);
    assert.equal(linked(), undefined);
    saveFinding({ ...finding, items:[], authority:{kind:'requirement',id:'I1'} });
    assert.deepEqual(linked(), [finding.id]);
    for (const change of [{role:'technical'}, {unit_id:'B2'}, {context_digest:'other'},
      {findings:[finding,finding]}, {item_verdicts:[]}, {findings:[{...finding,items:['I2']}]},
      {findings:[{...finding,id:'B1-business-F2'}]}, {findings:[{...finding,severity:'P1'}]}]) {
      saveFinding(finding, change);
      assert.equal(linked(), undefined);
    }
    saveFinding(finding);
    validation.items[0].findingIds = [finding.id];
    validation.complete = false;
    bind();
    assert.equal(linked(), undefined);
    delete validation.items[0].findingIds;
    validation.complete = true;
    bind();
    write('inputs/review-items.txt',items.replace('price','total'));
    assert.deepEqual(read(),notes);
    assert.ok(details().reviewSpec.citationsUnavailable);
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('Coverage joins only the exact requirement inputs of this validation', () => {
  const { prDetail } = require('../src/web/data');
  const { sha256, sha256Value } = require('../src/lib/util');
  const id = 'acme__shop__765', dir = path.join(process.env.ARW_RUNS_DIR,'prs',id);
  const requirements = JSON.stringify({items:[{id:'AC1',given:'Existing account',when:'Save',then:'Already saved',
    evidence:{quote:'Only one save',source:'Description'}},
    {id:'AC2',kind:'inferred',given:'Signed in',when:'Read',then:'Omit the field'},
    {id:'AC3',kind:'unexpected',given:'Signed out',when:'Read',then:'Ask for sign-in'}]});
  const items = JSON.stringify([{id:'I1',kind:'ac',acs:['AC1'],text:'Recorded behavior',expected:'Already saved',label:'CONFIRMED'}]);
  const input = (id, bytes) => ({id,kind:'requirement-unapproved',snapshot:'inputs/'+id+'.txt',sha256:sha256(bytes)});
  const body = { inputs:[input('requirements', requirements),input('review-items',items)] };
  const digest = sha256Value(body), pointer = {context_id:digest.slice(0,16),context_digest:digest};
  const rev = path.join(dir,'review','revisions',pointer.context_id);
  const row = {id:'I1',kind:'ac',result:'cannot_determine',verdicts:[]};
  const validation = {...pointer, status:'EXECUTED_PASS', jobs:[], findings:[], items:[row], gaps:[], usage:{}};
  const write = (name, value) => fs.writeFileSync(path.join(rev,name),typeof value==='string' ? value : JSON.stringify(value));
  const read = () => prDetail(id,'spec');
  try {
    fs.mkdirSync(path.join(rev,'inputs'),{recursive:true});
    fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify({identity:{repo:'acme/shop',pr:765},phases:{}}));
    fs.writeFileSync(path.join(dir,'review/context.json'),JSON.stringify(pointer));
    write('context.json',{...body,...pointer});
    write('validation.json',validation);
    write('inputs/review-items.txt',items);
    write('inputs/requirements.txt',requirements);
    const d = read();
    assert.equal(d.reviewSpec?.kind, 'requirement-unapproved');
    assert.equal(d.reviewSpec.requirements[0].evidence.quote, 'Only one save');
    assert.deepEqual(d.reviewSpec.requirements.map(r => r.kind), [undefined, 'inferred', undefined]);
    assert.deepEqual(d.items[0].acs, ['AC1']);
    const report = () => require('../src/lib/report').renderReport(dir,
      { ...validation, human_gate:{recorded:'NOT_RECORDED'}, checks:[], impacts:[], leads:[] },
      { repo:'acme/shop', pr:765, ticket:'PASTE' + 'A'.repeat(24) + '-1', intent:'unconfirmed' });
    assert.match(report(), /\| I1 .*Already saved/);
    assert.doesNotMatch(report(), /derived from the PR|at the SPEC gate/);
    write('inputs/review-items.txt', items.replace('Already saved', 'Obsolete expectation'));
    assert.doesNotMatch(report(), /Obsolete expectation/);
    assert.match(report(), /Requirement unavailable/);
    write('inputs/review-items.txt', items);
    const summary = () => prDetail(id, 'summary').brief;
    assert.equal(summary().behaviour.rows[0].expected, 'Already saved');
    assert.equal(summary().intent.confirmed, false);
    write('inputs/spec.txt', '## Open questions\n- **Q9** (gap) Unrelated question');
    assert.ok(!summary().decisions.some(q => q.source === 'Q9'));
    for (const view of ['summary','findings','common']) assert.equal(prDetail(id,view).reviewSpec,undefined);
    write('inputs/requirements.txt',requirements.replace('Only one save','Changed quote'));
    assert.deepEqual(read().reviewSpec.requirements,[]);
    assert.equal(read().items[0].text,'Recorded behavior');
    write('inputs/requirements.txt',requirements);
    for (const problem of [{context_digest:'old'}, {items:[{...row,kind:'gap'}]}]) {
      write('validation.json',{...validation,...problem});
      assert.deepEqual(read().reviewSpec.requirements,[]);
      assert.equal(read().items[0].text,'');
    }
    write('validation.json',validation);
    for (const invalid of [items.replace('Recorded behavior','New behavior'),'{']) {
      write('inputs/review-items.txt',invalid);
      const unavailable = read();
      assert.deepEqual(unavailable.reviewSpec.requirements,[]);
      assert.equal(unavailable.items[0].text,'');
      assert.equal(unavailable.items[0].result,'cannot_determine');
      const shown = summary().behaviour.rows[0];
      assert.equal(shown.result, 'cannot_determine');
      assert.equal(shown.expected, '');
      assert.ok(shown.cautions.includes('Requirement unavailable'));
    }
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('the inbox separates only a proven local range suffix from the subject', () => {
  const id='local__example__872151', dir=path.join(process.env.ARW_RUNS_DIR,'prs',id);
  const head='b'.repeat(40),base='a'.repeat(40),subject='Fix (old vs new)';
  const identity={repo:'local/example',pr:872151,head_sha:head,base_sha:base,base_ref:base,
    title:subject+' ('+head.slice(0,12)+' vs '+base+')',local:{mode:'range',base}};
  const items=[identity,{...identity,local:null},{...identity,head_sha:base},{...identity,base_sha:head},
    {...identity,local:{mode:'branch',base}},{...identity,title:identity.title+' more'}];
  try {
    for (const [i,item] of items.entries()) {
      const loc=dir+i;
      fs.mkdirSync(loc,{recursive:true});
      fs.writeFileSync(path.join(loc,'run.json'),JSON.stringify({identity:item,phases:{}}));
    }
    const prs=require('../src/web/data').listRuns().prs;
    for (const [i,item] of items.entries()) {
      const record=prs.find(r=>r.id===id+i);
      assert.equal(record.title,item.title);
      assert.deepEqual(record.range,i===0?{subject,head:head.slice(0,12),base:base.slice(0,12)}:undefined);
    }
  } finally {
    for (const i of items.keys()) fs.rmSync(dir+i,{recursive:true,force:true});
  }
});
const { advanceTicket } = require('../src/lib/ticket-pipeline');
const { gateState, ticketDir, prDir } = require('../src/lib/runs');
const { revisionDir } = require('../src/lib/freeze');

const TOKEN = 't'.repeat(48);
const fakeQueue = { list: () => [], get: () => null, readLog: () => ({ text: '', next: 0 }), cancel: () => null, enqueue: (j) => ({ id: 'job1', ...j }) };

function call(port, method, url, { body, headers = {} } = {}) {
  return fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, headers: res.headers, json: res.headers.get('content-type').includes('json') ? await res.json() : null, text: res.headers.get('content-type').includes('html') ? await res.text() : null }));
}

test('dashboard server', async (t) => {
  const ticketFile = path.join(tmpDir(), 'T.md');
  fs.writeFileSync(ticketFile, '# WEB-1\n\n## Acceptance Criteria\n- Refunds over 500 need a second approver.\n');
  const refundModel = {
    schema_version: '1.0',
    ticket: 'WEB-1',
    features: [{
      id: 'F1',
      name: 'Refund approval',
      variables: [{ id: 'amount', description: 'refund amount', type: 'integer', classes: [
        { id: 'neg', label: 'negative', validity: 'invalid', max: '0', max_inclusive: false },
        { id: 'small', label: '0..500', validity: 'valid', min: '0', min_inclusive: true, max: '500', max_inclusive: true },
        { id: 'large', label: '> 500', validity: 'valid', min: '500', min_inclusive: false },
      ] }],
      outcomes: [{ id: 'approvers', description: 'approvers needed' }],
      rules: [
        { id: 'R1', conditions: [{ variable: 'amount', classes: ['large'] }], results: [{ outcome: 'approvers', value: '2' }], acs: ['AC1'], label: 'CONFIRMED', source: { source: 'ticket', quote: 'Refunds over 500 need a second approver.' } },
        { id: 'R2', conditions: [{ variable: 'amount', classes: ['small'] }], results: [{ outcome: 'approvers', value: '1' }], acs: ['AC1'], label: 'INFERRED', source: { source: 'ticket', quote: '' } },
      ],
    }],
    other_acs: [],
    notes: '',
  };
  const exec = scriptedExecutor((prompt) => (prompt.startsWith('You audit') ? '{"missing":[],"invalid":[]}' : JSON.stringify(refundModel)));
  const res = await advanceTicket({ key: 'WEB-1', fromFile: ticketFile, executor: exec });
  assert.equal(res.state, 'AWAIT_GATE_SPEC', res.message);

  // A run with the appsmith#42411 shape: execution passed, but verification
  // still has four unverified areas and one cannot_determine item.
  const fixtureId = 'acme__web__9';
  const fixtureDir = prDir('acme/web', 9);
  const fixtureContext = '0123456789abcdef';
  fs.mkdirSync(path.join(fixtureDir, 'review'), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, 'run.json'), JSON.stringify({
    created_at: '2026-11-04T00:00:00.000Z',
    identity: { repo: 'acme/web', pr: 9, title: 'fixture with unverified work' },
    phases: {},
  }));
  fs.writeFileSync(path.join(fixtureDir, 'review', 'context.json'), JSON.stringify({ context_id: fixtureContext, context_digest: 'fixture' }));
  const fixtureRev = revisionDir(fixtureDir, fixtureContext);
  fs.mkdirSync(fixtureRev, { recursive: true });
  fs.writeFileSync(path.join(fixtureRev, 'validation.json'), JSON.stringify({
    context_id: fixtureContext,
    status: 'EXECUTED_PASS',
    recommendation: 'no_blocking_findings',
    complete: true,
    findings: [],
    items: [{ result: 'cannot_determine' }],
    gaps: [],
    evidence_gaps: [{ id: 'F1', limitations: ['The graph is partial.'] }],
    usage: { calls: 1, input_tokens: 1, output_tokens: 1, elapsed_ms: 1 },
  }));
  fs.writeFileSync(path.join(fixtureRev, 'synthesis.json'), JSON.stringify({ unverified: ['a', 'b', 'c', 'd'] }));

  const server = createServer({ port: 0, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  // createServer computed allowed hosts from port 0; rebuild with the real port.
  server.close();
  const real = createServer({ port, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => real.listen(port, '127.0.0.1', r));
  t.after(() => real.close());
  const auth = { 'X-ARW-Token': TOKEN };

  await t.test('page carries the token and a strict CSP', async () => {
    const r = await call(port, 'GET', '/');
    assert.equal(r.status, 200);
    assert.ok(r.text.includes(TOKEN));
    assert.match(r.text, /src="\/finding-reader\.js"/);
    assert.equal((await call(port, 'GET', '/finding-reader.js')).status, 200);
    assert.match(r.text, /src="\/review-notes\.js"/);
    assert.equal((await call(port, 'GET', '/review-notes.js')).status, 200);
    assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });

  await t.test('the theme loads before the stylesheet and the toolbar offers all three choices', async () => {
    const { text } = await call(port, 'GET', '/');
    assert.match(text, /<head>[\s\S]*<script src="\/theme\.js"><\/script>[\s\S]*href="\/style\.css"[\s\S]*<\/head>/);
    const control = text.match(/<header\b[^>]*>[\s\S]*?<select id="theme"[^>]*>([\s\S]*?)<\/select>[\s\S]*?<\/header>/);
    assert.ok(control);
    assert.deepEqual([...control[1].matchAll(/<option value="(\w+)">(\w+)<\/option>/g)].map(m => m.slice(1)),
      [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']]);
    const script = await call(port, 'GET', '/theme.js');
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type'), /javascript/);
  });

  await t.test('unexpected Host is refused (DNS rebinding)', async () => {
    // fetch() drops a custom Host header, so use a raw request.
    const status = await new Promise((resolve, reject) => {
      const req = require('node:http').request({ host: '127.0.0.1', port, path: '/api/runs', headers: { Host: `evil.example:${port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 421);
  });

  await t.test('writes need the token and a same-origin request', async () => {
    const body = { gate: 'SPEC', decision: 'approved' };
    assert.equal((await call(port, 'POST', '/api/tickets/WEB-1/gate', { body })).status, 403);
    assert.equal((await call(port, 'POST', '/api/tickets/WEB-1/gate', { body, headers: { ...auth, Origin: 'http://evil.example' } })).status, 403);
    assert.equal(gateState(ticketDir('WEB-1'), 'SPEC').decision, 'NOT_RECORDED');
  });

  await t.test('runs and ticket detail', async () => {
    const runs = await call(port, 'GET', '/api/runs');
    assert.deepEqual(runs.json.tickets.map((x) => [x.key, x.state]), [['WEB-1', 'AWAIT_GATE_SPEC']]);
    assert.ok(runs.json.tickets[0].items >= 3);
    const row = runs.json.prs.find((p) => p.id === fixtureId);
    assert.ok(row, 'the fixture PR is listed');
    assert.deepEqual([row.unverified, row.cannot_determine, row.gaps], [4, 1, 0]);
    assert.equal(row.evidence_limitations, 1, 'finding limitations are separate from coverage gaps');
    assert.equal(row.status, 'EXECUTED_PASS');
    assert.equal(row.recommendation, 'no_blocking_findings');
    const d = await call(port, 'GET', '/api/tickets/WEB-1');
    assert.equal(d.json.requirements.items[0].risk, 'money');
    assert.equal((await call(port, 'GET', '/api/tickets/..%2F..%2Fetc')).status, 400);
  });

  await t.test('only the SPEC actually displayed can receive a dashboard decision', async () => {
    const dir = ticketDir('WEB-1'), file = path.join(dir, 'spec.json');
    const original = fs.readFileSync(file);
    const get = async () => (await call(port, 'GET', '/api/tickets/WEB-1')).json;
    const opened = await get();
    const decide = (expected, decision = 'approved') => call(port, 'POST', '/api/tickets/WEB-1/gate', {
      body: { gate: 'SPEC', decision, expected, note: 'Recheck the amount.' }, headers: auth });
    try {
      fs.writeFileSync(file, JSON.stringify({ ...opened.spec, notes: 'changed in a different tab' }));
      assert.equal((await decide(opened.spec_version)).status, 409);
      assert.equal((await decide(opened.spec_version, 'rejected')).status, 409);
      assert.notEqual((await get()).spec_version, opened.spec_version);
      assert.equal((await decide(undefined)).status, 400);
      assert.equal((await decide('wrong')).status, 400);
      fs.unlinkSync(file);
      assert.equal((await decide(opened.spec_version)).status, 409);
      assert.equal((await get()).spec_version, null);
    } finally {
      fs.writeFileSync(file, original);
    }
    const lease = require('../src/lib/review-owner').acquire(dir, 'ticket');
    try {
      assert.equal((await decide(opened.spec_version)).status, 409);
      lease.check();
    } finally { lease.release(); }
    assert.equal(gateState(dir, 'SPEC').decision, 'NOT_RECORDED');
    assert.equal((await get()).spec_version, opened.spec_version);
    const rejected = await decide(opened.spec_version, 'rejected');
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.bound.sha256, opened.spec_version);
    assert.equal((await decide('0'.repeat(64))).status, 409);
    assert.equal(gateState(dir, 'SPEC').decision, 'rejected');
  });

  await t.test('spec detail; a rejection needs a note; approval binds the spec', async () => {
    const d = await call(port, 'GET', '/api/tickets/WEB-1');
    assert.equal(d.json.spec.features[0].boundaries[0].at.join('|'), '-1|0');
    assert.ok(d.json.spec.features[0].boundaries.some((b) => b.at.join('|') === '500|501'));
    const noNote = await call(port, 'POST', '/api/tickets/WEB-1/gate', { body: { gate: 'SPEC', decision: 'rejected' }, headers: auth });
    assert.equal(noNote.status, 400);
    assert.equal((await call(port, 'PUT', '/api/tickets/WEB-1/requirements', { body: { items: [] }, headers: auth })).status, 404, 'no editing: approve or reject only');
    const ok = await call(port, 'POST', '/api/tickets/WEB-1/gate', { body: { gate: 'SPEC', decision: 'approved', expected: d.json.spec_version, note: 'checked' }, headers: auth });
    assert.equal(ok.status, 200);
    assert.match(ok.json.by, /\(dashboard\)$/);
    assert.equal(gateState(ticketDir('WEB-1'), 'SPEC').valid, true);
  });

  await t.test('AT10–12: human SPEC link selects one PR and cannot be silently reused for another owner', async () => {
    const { authority } = require('../src/lib/reviewer-snapshot');
    const selected = { repo: 'acme/web', pr: 9, ticket: 'WEB-1' };
    assert.throws(() => authority(selected), /human approval/);
    const approval = await call(port, 'POST', '/api/tickets/WEB-1/gate', { body: { gate: 'SPEC', decision: 'approved', expected: (await call(port, 'GET', '/api/tickets/WEB-1')).json.spec_version, for_pr: 'acme/web#9' }, headers: auth });
    assert.equal(approval.status, 200);
    assert.equal(authority(selected).scope.mode, 'approved-spec');
    assert.throws(() => authority({ ...selected, repo: 'other/web' }), /human approval/);
    const file = path.join(ticketDir('WEB-1'), 'spec.md');
    const saved = fs.readFileSync(file);
    try {
      fs.appendFileSync(file, 'changed');
      assert.throws(() => authority(selected), /Stale/);
    } finally { fs.writeFileSync(file, saved); }
  });

  await t.test('an invalid review gate is a 409, not a 500', async () => {
    const file = path.join(fixtureRev, 'validation.json');
    const original = fs.readFileSync(file, 'utf8');
    const validation = JSON.parse(original);
    validation.complete = false;
    fs.writeFileSync(file, JSON.stringify(validation, null, 2));
    try {
      const refused = await call(port, 'POST', '/api/prs/acme__web__9/gate', { body: { decision: 'approved', note: 'looks fine' }, headers: auth });
      assert.equal(refused.status, 409, JSON.stringify(refused.json));
      assert.match(refused.json.error, /cannot approve REVIEW/);
    } finally {
      fs.writeFileSync(file, original);
    }
  });

  await t.test('job logs stream over SSE until the job ends', async () => {
    // A queue whose job writes its log in three steps, then finishes.
    let step = 0;
    const lines = ['$ node src/cli/arw.js review\n', 'start B1-business attempt=1 mode=full\n', 'accepted B1-business\n'];
    const job = { id: 'j1', kind: 'review', title: 'x', status: 'running' };
    const streamQueue = {
      ...fakeQueue,
      get: () => job,
      readLog: (id, from) => {
        const text = lines.slice(0, step).join('');
        return { text: text.slice(from), next: text.length, size: text.length };
      },
    };
    const probe = createServer({ port: 0, token: TOKEN, queue: streamQueue });
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const ssePort = probe.address().port;
    probe.close();
    const srv = createServer({ port: ssePort, token: TOKEN, queue: streamQueue });
    await new Promise((r) => srv.listen(ssePort, '127.0.0.1', r));
    const timer = setInterval(() => {
      step += 1;
      if (step >= lines.length) {
        step = lines.length;
        job.status = 'succeeded';
        clearInterval(timer);
      }
    }, 150);
    try {
      const res = await fetch(`http://127.0.0.1:${ssePort}/api/jobs/j1/stream`);
      assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
      const body = await res.text(); // the server closes the stream after "end"
      const events = body.split('\n\n').filter((b) => b.startsWith('event:')).map((b) => [b.match(/^event: (\w+)/)[1], JSON.parse(b.split('\ndata: ')[1])]);
      const logText = events.filter(([e]) => e === 'log').map(([, d]) => d.text).join('');
      assert.equal(logText, lines.join(''), 'every line arrives exactly once, in order');
      assert.deepEqual(events.filter(([e]) => e === 'status').map(([, d]) => d.status), ['running', 'succeeded']);
      assert.deepEqual(events[events.length - 1], ['end', { status: 'succeeded' }]);
    } finally {
      clearInterval(timer);
      srv.close();
    }
  });

  await t.test('run files are readable only inside their run', async () => {
    const ok = await call(port, 'GET', '/api/tickets/WEB-1/file?path=spec.md');
    assert.equal(ok.status, 200);
    assert.match(ok.json.text, /# Spec — WEB-1/);
    assert.equal((await call(port, 'GET', `/api/tickets/WEB-1/file?path=${encodeURIComponent('../../../package.json')}`)).status, 400);
    assert.equal((await call(port, 'GET', '/api/tickets/WEB-1/file?path=nope.md')).status, 404);
    const calls = await call(port, 'GET', '/api/tickets/WEB-1/calls');
    // (prompt.txt is written by the real codex runner; the scripted one does not)
    assert.ok(calls.json.some((c) => c.label === 'spec' && c.files.some((f) => f.endsWith('raw-candidate.txt'))), 'each call lists its attempt files');
    const intake = await call(port, 'GET', '/api/tickets/WEB-1/intake');
    assert.match(intake.json.source, /^file:/);
    const sys = await call(port, 'GET', '/api/system');
    assert.equal(sys.json.ticket_source.kind, 'file');
    assert.ok(!JSON.stringify(sys.json).includes('secret'), 'no secret values in the system view');
  });

  await t.test('config reports standard review limits without exposing invalid values', async () => {
    const keys = ['ARW_MAX_CALLS', 'ARW_MAX_INPUT_TOKENS'];
    const original = keys.map(k => process.env[k]);
    const apply = values => keys.forEach((k, i) => {
      if (values[i] === undefined) delete process.env[k];
      else process.env[k] = values[i];
    });
    try {
      for (const [values, calls, input] of [
        [[], 0, 0], [['0',''], 0, 0], [['32','1750000'], 32, 1750000],
        [['-1','3.5'], null, null], [['invalid-value-marker','9007199254740992'], null, null],
      ]) {
        apply(values);
        const cfg = (await call(port, 'GET', '/api/config')).json;
        assert.deepEqual(cfg.review_limits, { calls, input });
        assert.ok(!JSON.stringify(cfg).includes('invalid-value-marker'));
      }
    } finally { apply(original); }
  });

  await t.test('settings: writes need the token; secrets never come back', async () => {
    const changes = { CODEX_EFFORT: 'medium', JIRA_PAT: 'pat-from-ui' };
    assert.equal((await call(port, 'PUT', '/api/settings/env', { body: { changes } })).status, 403);
    const ok = await call(port, 'PUT', '/api/settings/env', { body: { changes }, headers: auth });
    assert.equal(ok.status, 200);
    const s = await call(port, 'GET', '/api/settings');
    assert.equal(s.json.env.find((e) => e.key === 'CODEX_EFFORT').value, 'medium');
    assert.equal(s.json.env.find((e) => e.key === 'JIRA_PAT').set, true);
    assert.ok(!JSON.stringify(s.json).includes('pat-from-ui'));
    assert.equal((await call(port, 'GET', '/api/config')).json.effort, 'medium', 'applies without a restart');
    const bad = await call(port, 'PUT', '/api/settings/env', { body: { changes: { ARW_WORKERS: '0' } }, headers: auth });
    assert.equal(bad.status, 422);
    const mcpTest = await call(port, 'POST', '/api/settings/mcp/test', { body: { server: { transport: 'stdio', command: process.execPath, args: [path.join(__dirname, 'fixtures', 'fake-mcp.js')] } }, headers: auth });
    assert.equal(mcpTest.json.ok, true, 'a draft MCP config can be tested before saving');
  });

  await t.test('reviews only for configured repositories', async () => {
    const r = await call(port, 'POST', '/api/reviews', { body: { repo: 'someone/else', pr: 1 }, headers: auth });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /not in config\/repos\.json/);
  });

  await t.test('first-run setup: environment, project files, presets; applying one needs the token', async () => {
    const s = await call(port, 'GET', '/api/setup');
    assert.equal(s.status, 200);
    assert.deepEqual(s.json.presets.map((p) => p.id), ['fast', 'thorough']);
    assert.ok(s.json.environment.items.some((i) => i.id === 'codex'));
    assert.equal(typeof s.json.environment.ready, 'boolean');
    assert.deepEqual(Object.keys(s.json.state).sort(), ['env', 'preset', 'repos']);
    assert.deepEqual(s.json.essentials, ['CODEX_MODEL', 'CODEX_EFFORT', 'ARW_OUTPUT_LANGUAGE', 'ARW_WORKERS', 'ARW_MAX_CALLS', 'ARW_PR_INTENT']);
    assert.equal((await call(port, 'POST', '/api/setup/preset', { body: { id: 'fast' } })).status, 403, 'writes need the token');
    assert.equal((await call(port, 'POST', '/api/setup/preset', { body: { id: 'nope' }, headers: auth })).status, 400);
    const applied = await call(port, 'POST', '/api/setup/preset', { body: { id: 'fast' }, headers: auth });
    assert.deepEqual([applied.status, applied.json.preset], [200, 'fast']);
    const env = (await call(port, 'GET', '/api/settings')).json.env;
    assert.equal(env.find((e) => e.key === 'ARW_REVIEW_MODE').value, 'single-agent');
    assert.equal(env.find((e) => e.key === 'CODEX_MODEL').essential, true);
    const init = await call(port, 'POST', '/api/setup/init', { body: {}, headers: auth });
    assert.equal(init.status, 200);
    assert.ok(Array.isArray(init.json.created));
    await call(port, 'PUT', '/api/settings/env', { body: { changes: { ARW_PRESET: null, CODEX_EFFORT: null, ARW_REVIEW_MODE: null, ARW_MAX_CALLS: null } }, headers: auth });
  });

  await t.test('a B7.1 benchmark queues just the selected tasks, fenced by the current attempt',async()=>{
    fs.writeFileSync(process.env.ARW_REPOS_FILE,JSON.stringify({repos:{'acme/shop':{checkout:tmpDir()}}}));
    const root=prDir('acme/shop',38),id='d'.repeat(32),dir=path.join(root,'reviewer','attempts',id);
    const {writeJsonAtomic,sha256Value}=require('../src/lib/util');
    const result={id,digest:'abc',progress:{pending:['T1.1']}};
    const run={identity:{repo:'acme/shop',pr:38},reviewer:{study:'B7.1',remote:{head:'abc'}},
      review:{units:[{id:'T1',covers:['file:a.ts'],chunks:[{paths:['a.ts'],lines:2}]}]}};
    writeJsonAtomic(path.join(dir,'run.json'),run);
    writeJsonAtomic(path.join(dir,'result.json'),result);
    writeJsonAtomic(path.join(root,'reviewer/current.json'),{id,result:sha256Value(result)});
    const url='/api/task-benchmarks';
    try {
      const info=await call(port,'GET',url+'?repo=acme%2Fshop&pr=38');
      assert.deepEqual(info.json.tasks.map(t=>[t.id,t.type,t.pending]),[['T1.1','file',true],['T1.2','integration',false]]);
      const body={repo:'acme/shop',pr:38,source:id,requestId:'f'.repeat(32),workers:4,tasks:['T1.2'],unbounded:true};
      const queued=await call(port,'POST',url,{body,headers:auth});
      assert.equal(queued.status,200);
      assert.deepEqual(queued.json.args,['benchmark-tasks','--repo','acme/shop','--pr','38','--source',id,
        '--request-id',body.requestId,'--workers','4','--tasks','T1.2','--unbounded']);
      assert.equal(queued.json.target.benchmark,body.requestId);
      const next={...body,study:'B7.2'};
      const updated=await call(port,'POST',url,{body:next,headers:auth});
      assert.deepEqual(updated.json.args,[...queued.json.args,'--study','B7.2']);
      const incremental=await call(port,'POST',url,{body:{...body,study:'B7.3'},headers:auth});
      assert.deepEqual(incremental.json.args,[...queued.json.args,'--study','B7.3']);
      const list=fakeQueue.list;
      fakeQueue.list=()=>[queued.json];
      try {assert.equal((await call(port,'POST',url,{body:next,headers:auth})).status,409);}
      finally {fakeQueue.list=list;}
      assert.equal((await call(port,'POST',url,{body:{...body,study:'B6'},headers:auth})).status,400);
      for(const change of [{source:'c'.repeat(32)},{tasks:['T2.1']},{tasks:['T1.1','T1.1']}])
        assert.equal((await call(port,'POST',url,{body:{...body,...change},headers:auth})).status,400);
    } finally { fs.unlinkSync(process.env.ARW_REPOS_FILE); }
  });

  await t.test('several PRs of a repository are queued in one request, one review job each', async () => {
    fs.writeFileSync(process.env.ARW_REPOS_FILE, JSON.stringify({ repos: { 'acme/shop': { checkout: tmpDir() } } }));
    try {
      const endpoint='/api/task-benchmarks';
      const bench={repo:'acme/shop',pr:8,requestId:'b'.repeat(32),source:'a'.repeat(32),workers:4,unbounded:true,tasks:['T1.1']};
      assert.equal((await call(port,'POST',endpoint,{body:bench})).status,403);
      for(const change of [{},{tasks:['../x']},{unbounded:false},{model:'changed'},{tasks:[]}])
        assert.equal((await call(port,'POST',endpoint,{body:{...bench,...change},headers:auth})).status,400);
      assert.equal((await call(port,'GET',endpoint+'/'+bench.requestId)).json.status,'waiting');
      const r = await call(port, 'POST', '/api/reviews/batch', { body: { repo: 'acme/shop', prs: [3, '5', 7, 3], workers: 2 }, headers: auth });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.jobs.map((j) => j.title), ['acme/shop#3', 'acme/shop#5', 'acme/shop#7'], 'in order, each PR once');
      assert.deepEqual(r.json.jobs[1].args, ['review', '--repo', 'acme/shop', '--pr', '5', '--workers', '2']);
      assert.deepEqual(r.json.jobs.map((j) => j.target.id), ['acme__shop__3', 'acme__shop__5', 'acme__shop__7']);
      const mixed = specByPr => call(port, 'POST', '/api/reviews/batch', {
        body: { repo: 'acme/shop', prs: [8, 6, 4, 6], specByPr }, headers: auth });
      const choices = { 4: { mode: 'auto' }, 6: { mode: 'ticket', ticket: 'PAY-6' }, 8: { mode: 'code' } };
      const routed = await mixed(choices);
      assert.deepEqual(routed.json.jobs.map(j => j.args.slice(4)), [['8', '--code-only'], ['6', '--ticket', 'PAY-6'], ['4']]);
      for (const bad of [null, [], {}, { ...choices, 9: choices[4] }, ...[
        null, { mode: 'wrong' }, { mode: 'ticket' }, { mode: 'ticket', ticket: 'bad' },
        { mode: 'code', ticket: 'PAY-6' }, { mode: 'auto', workers: 1 },
      ].map(row => ({ ...choices, 6: row }))]) assert.equal((await mixed(bad)).status, 400);
      const singleCode = codeOnly => call(port, 'POST', '/api/reviews', { body: { repo: 'acme/shop', pr: 10, codeOnly }, headers: auth });
      assert.equal((await singleCode(true)).json.args.at(-1), '--code-only');
      assert.equal((await singleCode('false')).status, 400);
      const text = '## Acceptance Criteria\n- Hội viên được giảm 10%.\n';
      const paste = { mode: 'paste', text };
      const batch = await mixed({ ...choices, 4: paste, 6: paste });
      assert.equal(batch.status, 200);
      const [codeJob, a, b] = batch.json.jobs;
      assert.equal(codeJob.args.at(-1), '--code-only');
      assert.notEqual(a.args.at(-1), b.args.at(-1));
      for (const job of [a, b]) {
        assert.equal(job.args.at(-2), '--pasted-spec');
        assert(!JSON.stringify(job).includes('Hội viên'));
        assert.equal(fs.readFileSync(path.join(ticketDir(job.args.at(-1)), 'pasted.md'), 'utf8'), text);
      }
      const direct = change => call(port, 'POST', '/api/reviews', { body: { repo: 'acme/shop', pr: 6, specText: text, ...change }, headers: auth });
      assert.deepEqual((await direct({})).json.args, a.args);
      assert.notEqual((await direct({ specText: text + 'Edited' })).json.args.at(-1), a.args.at(-1));
      for (const bad of [{ ticket: 'PAY-7' }, { codeOnly: true }, { specText: '  ' }, { specText: 42 }, { freeReview: true }])
        assert.equal((await direct(bad)).status, 400);
      for (const bad of [{ ...paste, ticket: 'PAY-9' }, { mode: 'paste', text: '' }, { mode: 'auto', text }])
        assert.equal((await mixed({ ...choices, 4: bad })).status, 400);
      const solo = await call(port, 'POST', '/api/tickets', { body: { text }, headers: auth });
      assert.equal(solo.status, 200);
      assert.equal(solo.json.args[2], '--from-file');
      assert.equal(fs.readFileSync(solo.json.args[3], 'utf8'), text);
      assert.notEqual(solo.json.args[1], a.args.at(-1));
      assert.equal((await call(port, 'POST', '/api/tickets', { body: { text: ' ' }, headers: auth })).status, 400);
      const one = await call(port, 'POST', '/api/reviews', { body: { repo: 'acme/shop', pr: 9, ticket: 'SHOP-1' }, headers: auth });
      assert.deepEqual([one.status, one.json.args], [200, ['review', '--repo', 'acme/shop', '--pr', '9', '--ticket', 'SHOP-1']]);
      assert.equal((await call(port, 'POST', '/api/reviews', { body: { repo: 'acme/shop', pr: 9, ticket: 'bad key' }, headers: auth })).status, 400);
      for (const body of [{ repo: 'acme/shop', prs: [] }, { repo: 'acme/shop', prs: ['x'] }, { repo: 'acme/shop', prs: Array.from({ length: 21 }, (_, i) => i + 1) }, { repo: 'someone/else', prs: [1] }]) {
        assert.equal((await call(port, 'POST', '/api/reviews/batch', { body, headers: auth })).status, 400, JSON.stringify(body).slice(0, 80));
      }
      assert.equal((await call(port, 'POST', '/api/reviews/batch', { body: { repo: 'acme/shop', prs: [1] } })).status, 403, 'writes need the token');
    } finally {
      fs.rmSync(process.env.ARW_REPOS_FILE, { force: true });
    }
  });

  await t.test('rejection memory and acceptance endpoints', async () => {
    assert.equal((await call(port, 'POST', '/api/prs/acme__shop__1/findings/B1-business-F1/reject', { body: { reason: 'x' } })).status, 403, 'writes need the token');
    const noReason = await call(port, 'POST', '/api/prs/acme__shop__1/findings/B1-business-F1/reject', { body: {}, headers: auth });
    assert.equal(noReason.status, 400);
    assert.match(noReason.json.error, /reason is needed/);
    assert.equal((await call(port, 'POST', '/api/prs/acme__shop__1/findings/B1-business-F1/reject', { body: { reason: 'noise' }, headers: auth })).status, 400, 'no such run');
    assert.deepEqual((await call(port, 'GET', '/api/memory')).json, []);
    assert.equal((await call(port, 'POST', '/api/memory/RJ-0123456789/forget', { body: {}, headers: auth })).status, 404);
    assert.equal((await call(port, 'GET', '/api/acceptance')).json.total.rate, null);
  });

  await t.test('evals: list, run as a job, unknown runs are 404', async () => {
    const list = await call(port, 'GET', '/api/evals');
    assert.deepEqual([list.json.cases, list.json.runs], [[], []]);
    assert.equal((await call(port, 'GET', '/api/evals/nope')).status, 404);
    assert.equal((await call(port, 'POST', '/api/evals/run', { body: {} })).status, 403);
    const job = await call(port, 'POST', '/api/evals/run', { body: { cases: ['a', 'b;rm -rf', 'c'], label: 'prompt-v2' }, headers: auth });
    assert.deepEqual(job.json.args, ['eval', 'run', '--case', 'a,c', '--label', 'prompt-v2'], 'case ids are filtered');
    assert.equal((await call(port, 'POST', '/api/evals/nope/label', { body: { case: 'a', finding: 'x', as: 'tp' }, headers: auth })).status, 404);
  });

  await t.test('local reviews: a git directory becomes a queued job; bad input is refused', async () => {
    const repo = makeRepo();
    const ok = await call(port, 'POST', '/api/reviews/local', { body: { dir: repo.dir, base: 'main', mode: 'staged' }, headers: auth });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.args, ['review', '--local', repo.dir, '--base', 'main', '--mode', 'staged']);
    assert.match(ok.json.target.id, /^local__arw-repo-\w+__\d{6}$/);
    for (const body of [{ dir: 'relative/path' }, { dir: repo.dir, base: '--upload-pack=x' }, { dir: repo.dir, mode: 'everything' }, { dir: tmpDir() }]) {
      assert.equal((await call(port, 'POST', '/api/reviews/local', { body, headers: auth })).status, 400, JSON.stringify(body));
    }
  });
});

// Incident: GET /api/github/prs for a repository gh cannot see threw the gh
// process error, whose `status` is the exit code (1); the server used it as
// the HTTP status, writeHead threw and the dashboard died with its jobs.
test('a failing route never uses a process exit code as the HTTP status', () => {
  const { httpStatusOf } = require('../src/web/server');
  const gh = Object.assign(new Error('Command failed: gh pr list'), { status: 1 });
  assert.equal(httpStatusOf(gh), 500);
  assert.equal(httpStatusOf(Object.assign(new Error('x'), { status: 404 })), 404);
  assert.equal(httpStatusOf(new Error('x')), 500);
  assert.equal(httpStatusOf(Object.assign(new Error('x'), { status: 700 })), 500);
});

test('a list of PR numbers: commas or spaces, each once, 1..20 of them', () => {
  const { parsePrList } = require('../src/lib/github');
  assert.deepEqual(parsePrList('12,15, 20 12'), [12, 15, 20]);
  assert.deepEqual(parsePrList([7, '8']), [7, 8]);
  assert.deepEqual(parsePrList(42), [42]);
  for (const bad of ['', 'x', '0', '1.5', '-3', Array.from({ length: 21 }, (_, i) => i + 1)]) assert.throws(() => parsePrList(bad), /PR number/);
});

// Incident: browsers compile pattern="" with the v flag, where an unescaped
// "/" or "-" in a class is a syntax error; the field then breaks the form.
test('every input pattern of the dashboard is a valid v-flag regular expression', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'public', 'app.js'), 'utf8');
  // Each value as the browser gets it: the JS string literal, evaluated.
  const patterns = [...src.matchAll(/pattern: ('(?:[^'\\]|\\.)*')/g)].map((m) => new Function(`return ${m[1]};`)());
  assert.ok(patterns.length >= 4);
  for (const p of patterns) assert.doesNotThrow(() => new RegExp(`^(?:${p})$`, 'v'), p);
});

test('dashboard reads historical PR runs containing legacy repro/impacted_tests artifacts cleanly', async (t) => {
  const { prDir } = require('../src/lib/runs');
  const legacyDir = prDir('acme/legacy', 42);
  const revDir = path.join(legacyDir, 'review', 'revisions', 'c_legacy');
  fs.mkdirSync(path.join(revDir, 'repro'), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'run.json'), JSON.stringify({
    identity: { repo: 'acme/legacy', pr: 42, title: 'Legacy PR', head_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40) },
    phases: {
      prepare: { status: 'EXECUTED_PASS', at: '2026-10-01T10:00:00Z' },
      batch: { status: 'EXECUTED_PASS', at: '2026-10-01T10:05:00Z' },
      repro: { status: 'EXECUTED_PASS', at: '2026-10-01T10:06:00Z', counts: { confirmed: 1 } },
    },
  }));
  fs.writeFileSync(path.join(legacyDir, 'static.json'), JSON.stringify({
    impacted_tests: { status: 'EXECUTED_PASS', ran: [{ path: 'tests/test_x.py', verdict: 'passing', elapsed_ms: 120 }] },
  }));
  fs.writeFileSync(path.join(legacyDir, 'review', 'context.json'), JSON.stringify({ context_id: 'c_legacy' }));
  fs.writeFileSync(path.join(revDir, 'validation.json'), JSON.stringify({
    context_id: 'c_legacy',
    status: 'EXECUTED_PASS',
    complete: true,
    recommendation: 'changes_requested',
    jobs: [],
    findings: [
      { id: 'B1-business-F1', severity: 'P1', label: 'CONFIRMED', evidence_level: 'L3', state: 'stands', votes: 2, suggestion: false },
    ],
    gaps: [],
  }));
  fs.writeFileSync(path.join(revDir, 'repro', 'B1-business-F1.json'), JSON.stringify({ finding_id: 'B1-business-F1', status: 'RED_PROVEN', runs: [{ elapsed_ms: 300 }] }));
  fs.writeFileSync(path.join(revDir, 'receipts.json'), JSON.stringify({}));

  const probe = createServer({ port: 0, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  probe.close();
  const server = createServer({ port, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => server.close());

  for (const url of ['/api/runs', '/api/prs/acme__legacy__42', '/api/prs/acme__legacy__42/progress', '/api/prs/acme__legacy__42/calls']) {
    const r = await call(port, 'GET', url);
    assert.equal(r.status, 200, `${url} should return 200`);
    assert.ok(r.json !== null, `${url} should return JSON`);
  }
  const runs = await call(port, 'GET', '/api/runs');
  assert.ok(runs.json.prs.some((p) => p.id === 'acme__legacy__42'));
  const detail = await call(port, 'GET', '/api/prs/acme__legacy__42');
  assert.equal(detail.json.findings.length, 1);
  assert.equal(detail.json.findings[0].trust_tier, 'CORROBORATED', 'legacy findings derive fallback trust_tier');
});

test('Action Hub endpoints: retired knowledge route, flow_graph/advisor on prDetail, handoff on ticketDetail, structured rejection kind, publish needs_verification', async (t) => {
  const { prDir, ticketDir } = require('../src/lib/runs');
  const { revisionDir } = require('../src/lib/freeze');
  const { sha256Value, writeJsonAtomic } = require('../src/lib/util');
  const { validationDigest, packetHashes } = require('../src/lib/artifacts');
  const memory = require('../src/lib/memory');

  const kDir = path.join(process.env.ARW_RUNS_DIR, 'knowledge');
  fs.mkdirSync(kDir, { recursive: true });
  writeJsonAtomic(path.join(kDir, 'acme__hub.json'), {
    schema_version: '1.0',
    repo: 'acme/hub',
    runs_distilled: 4,
    defect_hotspots: { 'src/Order.java': { count: 3, runs: 2, severities: ['P1', 'P2'] } },
    domain_rules: [{ severity: 'P1', path: 'src/Order.java', title: 'Require auth on cancel', authority: 'inferred:engineering-judgement', at: '2026-12-06T00:00:00Z' }],
    call_chains: [{ from_path: 'src/Ctrl.java', from_symbol: 'Ctrl.cancel', to_path: 'src/Order.java', to_symbol: 'Order.cancel', seen: 2 }],
    result_codes: ['ERR_UNAUTHORIZED'],
    updated_at: '2026-12-06T01:00:00Z',
  });

  // Ticket with handoff.md
  const tKey = 'HUB-9';
  const tDir = ticketDir(tKey);
  writeJsonAtomic(path.join(tDir, 'run.json'), { created_at: '2026-12-06T00:00:00Z', stages: {} });
  fs.writeFileSync(path.join(tDir, 'handoff.md'), '# Behavior Handoff: HUB-9\n- AC1: Reject negative quantity.\n');

  // PR with flow-graph.json, advisor/advice.json, and findings for reject(kind) + publish-preview(needs_verification)
  const repo = makeRepo();
  const git = require('../src/lib/git');
  const ORDER = 'src/main/java/com/acme/OrderService.java';
  const orderLines = fs.readFileSync(path.join(repo.dir, ORDER), 'utf8').split('\n');
  const dir = prDir('acme/hub', 15);
  const ctxId = 'a1b2c3d4e5f60718';
  const patch = git.diffPatch(repo.dir, repo.base, repo.head);
  const ctxBody = {
    schema_version: '1.0',
    project: null,
    source: { checkout: repo.dir, base_sha: repo.base, head_sha: repo.head, patch_sha256: sha256Value(patch), changed_files: [ORDER], reviewable: [ORDER] },
    plan_sha256: '1'.repeat(64),
    tool_sha256: '2'.repeat(64),
    execution: {},
    inputs: [],
  };
  const ctxDigest = sha256Value(ctxBody);
  fs.mkdirSync(path.join(dir, 'review'), { recursive: true });
  writeJsonAtomic(path.join(dir, 'review', 'context.json'), { context_id: ctxId, context_digest: ctxDigest });
  const rdir = revisionDir(dir, ctxId);
  fs.mkdirSync(path.join(rdir, 'packets', 'technical'), { recursive: true });
  fs.mkdirSync(path.join(rdir, 'advisor'), { recursive: true });
  writeJsonAtomic(path.join(rdir, 'context.json'), { ...ctxBody, context_id: ctxId, context_digest: ctxDigest, frozen_at: '2026-12-06T00:00:00Z' });
  fs.writeFileSync(path.join(rdir, 'review.patch'), patch);

  const findingCor = {
    id: 'T1-technical-F1',
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Exact threshold excluded',
    asis: 'Strict > ignores 1,000,000',
    tobe: 'Include >= 1,000,000',
    impact: 'Misses boundary tier',
    evidence: [{ kind: 'code', path: ORDER, start_line: 8, end_line: 8, quote: orderLines[7] }],
    fix: { kind: 'code_change', asis: orderLines[7], tobe: orderLines[7].replace('> 0', '>= 0'), reason: 'Fix comparison' },
    authority: { kind: 'inferred', id: 'engineering-judgement' },
    trigger: { given: 'exact threshold', when: 'discount called', then: '0 returned' },
  };
  const findingSpUnv = {
    id: 'T1-technical-F2',
    severity: 'P2',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Unverified single-pass edge case',
    asis: 'No negative check',
    tobe: 'Guard negative total',
    impact: 'Negative discount',
    evidence: [{ kind: 'code', path: ORDER, start_line: 9, end_line: 9, quote: orderLines[8] }],
    fix: { kind: 'code_change', asis: orderLines[8], tobe: orderLines[8], reason: 'Add check' },
    authority: { kind: 'inferred', id: 'engineering-judgement' },
    trigger: { given: 'negative total', when: 'discount called', then: 'negative output' },
  };
  const findingAliased = {
    id: 'T1-technical-F3',
    severity: 'P4',
    category: 'defect',
    confidence: 'LIKELY',
    title: 'Duplicate threshold edge note',
    asis: 'Uses strict > comparison',
    tobe: 'Use >= 1,000,000',
    impact: 'Boundary check',
    evidence: [{ kind: 'code', path: ORDER, start_line: 8, end_line: 8, quote: orderLines[7] }],
    fix: { kind: 'code_change', asis: orderLines[7], tobe: orderLines[7].replace('> 0', '>= 0'), reason: 'Fix comparison' },
    authority: { kind: 'inferred', id: 'engineering-judgement' },
    trigger: { given: 'exact threshold', when: 'discount called', then: '0 returned' },
  };
  writeJsonAtomic(path.join(rdir, 'packets', 'technical', 'T1.json'), {
    schema_version: '1.0',
    context_digest: ctxDigest,
    unit_id: 'T1',
    role: 'technical',
    summary: 'done',
    dependency_refs: [],
    coverage: [],
    item_verdicts: [],
    findings: [findingCor, findingSpUnv, findingAliased],
    recommendation: 'findings',
  });
  writeJsonAtomic(path.join(rdir, 'synthesis.json'), {
    overview: [],
    unverified: [],
    aliases: [{ id: 'T1-technical-F3', duplicate_of: 'T1-technical-F1', reason: 'Same boundary condition check' }],
  });
  const jobs = [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS', errors: [] }];
  const validation = {
    context_id: ctxId,
    context_digest: ctxDigest,
    status: 'EXECUTED_PASS',
    complete: true,
    recommendation: 'changes_requested',
    human_gate: { recorded: 'NOT_RECORDED', bound_to_current_context: false },
    findings: [
      { ...findingCor, bucket: 'defect', state: 'stands', votes: 2, corroborated: true, trust_tier: 'CORROBORATED', canonical: true, suggestion: false },
      { ...findingSpUnv, bucket: 'needs_verification', file_voters: 2, rebuttal_gates: { reachable: 'yes', pr_introduced: 'yes', in_repo_contract: 'yes', concrete_harm: 'yes' }, state: 'stands', votes: 1, corroborated: false, trust_tier: 'SINGLE_PASS', canonical: true, suggestion: false },
      { ...findingAliased, bucket: 'defect', state: 'not_challenged', votes: 1, corroborated: false, trust_tier: 'SINGLE_PASS', canonical: false, suggestion: false },
    ],
    jobs,
    gaps: [],
    items: [],
    checks: [],
    impacts: [],
    warnings: [],
    size: null,
    opt_outs: [],
    carried_over: null,
    synthesis: { present: true, valid: true, errors: [] },
    usage: { calls: 1, repair_calls: 0, input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, elapsed_ms: 1, plan: { calls: 0, input_tokens: 0, output_tokens: 0 } },
  };
  validation.artifacts = { packets: packetHashes(dir, ctxId, jobs) };
  writeJsonAtomic(path.join(dir, 'run.json'), {
    identity: { repo: 'acme/hub', pr: 15, head_sha: repo.head, base_sha: repo.base, title: 'Action Hub PR' },
    phases: {},
    validation_sha256: validationDigest(validation),
  });
  writeJsonAtomic(path.join(rdir, 'validation.json'), validation);
  writeJsonAtomic(path.join(dir, 'flow-graph.json'), {
    schema_version: '1.0',
    fanout_mode: 'full',
    entrypoints: 1,
    fanout_capped: false,
    max_entrypoints: 5,
    global_guards: [{ framework: 'spring', kind: 'auth', path: 'src/Sec.java', line: 10, route_prefix: '/api/**', permit_all: false, detail: '.authenticated()' }],
    flows: [{
      id: 'FLOW-1',
      entrypoint: { kind: 'HTTP', label: 'HTTP POST /api/discount', path: 'src/Ctrl.java', symbol: 'Ctrl.discount', line: 5, tags: ['tx'] },
      chain: [{ path: ORDER, symbol: 'OrderService.discount', line: 8, changed: true, tags: [] }],
      sinks: [{ kind: 'External-HTTP', symbol: 'restTemplate.post', path: 'src/Client.java', line: 22, in_tx: true }],
      global_guards: [{ framework: 'spring', kind: 'auth', path: 'src/Sec.java', line: 10, route_prefix: '/api/**', permit_all: false, detail: '.authenticated()' }],
      downstream_repos: [],
      siblings: [],
      entity_siblings: [],
      async_consumers: [],
      delta: ['sink added: External-HTTP'],
    }],
    witness_flows: [],
  });
  writeJsonAtomic(path.join(rdir, 'advisor', 'status.json'), { status: 'EXECUTED_PASS', at: '2026-12-06T00:00:00Z', clusters: 1 });
  writeJsonAtomic(path.join(rdir, 'advisor', 'advice.json'), {
    schema_version: '1.0',
    context_digest: ctxDigest,
    clusters: [{
      cluster_id: 'C1',
      finding_ids: ['T1-technical-F1'],
      recommended_option_id: 'OPT1',
      rationale: 'Minimal fix preserves ABI',
      plan_steps: ['Update comparison to >= 0', 'Add boundary unit test'],
      follow_up_pr: 'Extract pricing policy config',
      options: [{ id: 'OPT1', kind: 'minimal_patch', effort: 'low', risk: 'low', summary: 'Use >= 0 comparison', tradeoffs: 'None' }],
    }],
  });

  const probe = createServer({ port: 0, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  probe.close();
  const server = createServer({ port, token: TOKEN, queue: fakeQueue });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => server.close());
  const auth = { 'X-ARW-Token': TOKEN };

  const kn = await call(port, 'GET', '/api/knowledge');
  assert.equal(kn.status, 404);

  const tk = await call(port, 'GET', '/api/tickets/HUB-9');
  assert.equal(tk.status, 200);
  assert.match(tk.json.handoff, /Behavior Handoff: HUB-9/);

  const pr = await call(port, 'GET', '/api/prs/acme__hub__15');
  assert.equal(pr.status, 200);
  assert.equal(pr.json.flow_graph.flows.length, 1);
  assert.equal(pr.json.advisor.status, 'EXECUTED_PASS');
  assert.equal(pr.json.advisor.clusters[0].recommended_option_id, 'OPT1');
  const aliasedMeta = pr.json.findings.find((f) => f.id === 'T1-technical-F3');
  assert.equal(aliasedMeta.duplicate_of, 'T1-technical-F1');
  assert.equal(aliasedMeta.alias_reason, 'Same boundary condition check');
  const nvMeta = pr.json.findings.find((f) => f.id === 'T1-technical-F2');
  assert.equal(nvMeta.ui_bucket, 'needs_verification');
  assert.equal(nvMeta.file_voters, 2);
  assert.deepEqual(nvMeta.rebuttal_gates, { reachable: 'yes', pr_introduced: 'yes', in_repo_contract: 'yes', concrete_harm: 'yes' });

  const prevPreview = process.env.ARW_TRUST_TIER_INLINE;
  process.env.ARW_TRUST_TIER_INLINE = 'on';
  try {
    const pv = await call(port, 'GET', '/api/prs/acme__hub__15/publish-preview?min=P3');
    assert.equal(pv.status, 200);
    assert.equal(pv.json.needs_verification.length, 1);
    assert.equal(pv.json.needs_verification[0].finding_id, 'T1-technical-F2');
  } finally {
    if (prevPreview === undefined) delete process.env.ARW_TRUST_TIER_INLINE; else process.env.ARW_TRUST_TIER_INLINE = prevPreview;
  }

  const url='/api/prs/acme__hub__15/judgements';
  const state=(await call(port,'GET',url)).json;
  const assessment={version:state.version,context_id:ctxId,finding_id:findingCor.id,
    finding_hash:state.hashes[findingCor.id],label:'valid',reason:'verified trigger'};
  assert.equal((await call(port,'POST',url,{body:assessment})).status,403);
  const assess=body=>call(port,'POST',url,{headers:auth,body});
  assert.equal((await assess(assessment)).status,200);
  assert.equal((await assess(assessment)).status,200);
  assert.equal((await assess({...assessment,label:'unsure'})).status,409);
  assert.equal((await assess({...assessment,context_id:'old'})).status,409);
  assert.equal((await assess({...assessment,label:'tp'})).status,400);
  assert.equal((await assess({...assessment,version:1,label:'unsure'})).status,200);
  assert.equal((await call(port,'GET',url)).json.entries.length,2);
  const badKind = await call(port, 'POST', '/api/prs/acme__hub__15/findings/T1-technical-F1/reject', { body: { reason: 'style', kind: 'invalid_kind' }, headers: auth });
  assert.equal(badKind.status, 400);

  const okReject = await call(port, 'POST', '/api/prs/acme__hub__15/findings/T1-technical-F1/reject', { body: { reason: 'Stylistic preference', kind: 'wontfix_style' }, headers: auth });
  assert.equal(okReject.status, 200);
  const savedMem = memory.loadMemory().entries.find((e) => e.id === okReject.json.id);
  assert.equal(savedMem.kind, 'wontfix_style');
});
