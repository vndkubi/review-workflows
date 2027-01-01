'use strict';
// A tiny DOM shim for the plain browser app. No jsdom dependency: h() only
// creates elements and text nodes, so this is enough to prove the table does
// not turn model text into markup and that unverified work is warned about.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Node {
  constructor() {
    this.children = [];
  }
}

class Text extends Node {
  constructor(text) {
    super();
    this.text = String(text);
  }
  get textContent() {
    return this.text;
  }
}

class Element extends Node {
  constructor(tag) {
    super();
    this.tagName = tag;
    this.className = '';
    this.classList = { toggle: () => {} };
    this.value = '';
    this.attributes = {};
    this.dataset = {};
  }
  append(...nodes) {
    for (const node of nodes.flat()) if (node != null) this.children.push(node instanceof Node ? node : new Text(node));
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  setCustomValidity(message) { this.validationMessage = message; }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  addEventListener(type, listener) {
    this.listeners ??= {};
    this.listeners[type] = listener;
  }
  get textContent() {
    return this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.children = [new Text(value)];
  }
}

// Run the early theme script before the rest of the DOM exists, as on reload.
function themePage(saved, { dark = false, blocked = false } = {}) {
  const window = new Element('window'), document = new Element('document');
  const media = new Element('media'), picker = new Element('select');
  const root = document.documentElement = new Element('html');
  media.matches = dark;
  window.matchMedia = query => {
    assert.equal(query, '(prefers-color-scheme: dark)');
    return media;
  };
  const writes = [], notices = [];
  const storage = {
    getItem(key) { assert.equal(key, 'arw:theme'); return saved; },
    setItem(key, value) { writes.push([key, value]); },
  };
  Object.defineProperty(window, 'localStorage', { get() {
    if (blocked) throw new Error('Storage disabled');
    return storage;
  } });
  const file = path.join(__dirname, '../src/web/public/theme.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { window, document, toast: message => notices.push(message) }, { filename: 'theme.js' });
  const firstPaint = root.dataset.theme;
  document.getElementById = id => id === 'theme' ? picker : null;
  document.listeners.DOMContentLoaded();
  return {
    firstPaint, root, picker, writes, storage, notices,
    choose(value) { picker.value = value; picker.listeners.change(); },
    system(value) { media.matches = value; media.listeners.change(); },
    sync(key, newValue, storageArea = storage) { window.listeners.storage({ key, newValue, storageArea }); },
  };
}

test('theme follows system changes until overridden, and restores the override before first paint', () => {
  const p = themePage(null, { dark: true });
  assert.equal(p.firstPaint, 'dark');
  assert.equal(p.picker.value, 'system');
  p.system(false);
  assert.equal(p.root.dataset.theme, 'light');
  assert.deepEqual(p.writes, []);
  p.choose('dark');
  p.system(true);
  p.system(false);
  assert.equal(p.root.dataset.theme, 'dark');
  assert.deepEqual(p.writes, [['arw:theme', 'dark']]);
  assert.equal(themePage(p.writes[0][1]).firstPaint, 'dark');
  p.choose('light');
  p.system(true);
  assert.equal(p.root.dataset.theme, 'light');
  assert.equal(themePage(p.writes.at(-1)[1], { dark: true }).firstPaint, 'light');
  p.choose('system');
  assert.equal(p.root.dataset.theme, 'dark');
  assert.deepEqual(p.writes.at(-1), ['arw:theme', 'system']);
  assert.deepEqual(p.notices, []);
  p.system(false);
  assert.equal(p.root.dataset.theme, 'light');
});

test('theme updates across tabs without writing back or accepting arbitrary stored values', () => {
  const p = themePage('<bad value>');
  assert.equal(p.firstPaint, 'light');
  assert.equal(p.picker.value, 'system');
  p.sync('arw:theme', 'dark');
  assert.equal(p.root.dataset.theme, 'dark');
  assert.equal(p.picker.value, 'dark');
  p.sync('unrelated', 'light');
  p.sync('arw:theme', 'light', {});
  assert.equal(p.root.dataset.theme, 'dark');
  p.sync(null, null);
  assert.equal(p.root.dataset.theme, 'light');
  assert.equal(p.picker.value, 'system');
  assert.deepEqual(p.writes, []);
});

test('the theme picker remains usable with blocked storage or a failed save', () => {
  for (const blocked of [true, false]) {
    const p = themePage(null, { blocked });
    p.storage.setItem = () => { throw new Error('No space'); };
    p.choose('dark');
    assert.equal(p.root.dataset.theme, 'dark');
    assert.equal(p.picker.value, 'dark');
    assert.match(p.notices[0], /this page only/i);
    p.choose('system');
    assert.equal(p.root.dataset.theme, 'light');
  }
});

function makeContext() {
  const byId = new Map();
  const body = new Element('body');
  const document = {
    body,
    createElement: (tag) => {
      const el = new Element(tag);
      el.focus = () => { document.activeElement = el; };
      return el;
    },
    createTextNode: (text) => new Text(text),
    getElementById: (id) => {
      if (!byId.has(id)) byId.set(id, new Element('div'));
      return byId.get(id);
    },
    querySelector: (selector) => (selector.includes('arw-token') ? { content: 'test-token' } : null),
  };
  const window = { addEventListener() {}, matchMedia: () => ({ matches: true }) };
  const context = vm.createContext({
    console,
    document,
    window,
    Node,
    URL,
    URLSearchParams,
    Blob,
    setInterval: () => 0,
    clearInterval() {},
    fetch: () => Promise.reject(new Error('no dashboard server in this test')),
  });
  const root = path.join(__dirname, '..', 'src', 'web', 'public');
  vm.runInContext(fs.readFileSync(path.join(root, 'finding-reader.js'), 'utf8'), context, { filename: 'finding-reader.js' });
  vm.runInContext(fs.readFileSync(path.join(root, 'review-notes.js'), 'utf8'), context, { filename: 'review-notes.js' });
  const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  vm.runInContext(`${source}\nthis.__prTable = prTable; this.__prSummary = prSummary; this.__onboardView = onboardSessionView; this.__briefView = briefView; this.__resolvePrView = resolvePrView; this.__flowsView = flowsView; this.__advisorView = advisorView; this.__findingsView = findingsView; this.__buildFixPrompt = buildFixPrompt; this.__handoffView = handoffView;`, context, { filename: 'app.js' });
  return context;
}

test('input evidence keeps body rules separate from declarations and refuses ambiguous matches',()=>{
  const {fieldGroups,peerFields}=vm.runInContext('({fieldGroups,peerFields})',makeContext());
  const pins=['a/b','a'.repeat(40),'b'.repeat(40)];
  const api={args:['request-fields',...pins,'api.json'],requests:{compared:1,gaps:[],changes:[
    {key:'PUT /orders/{id}',id:'save',fields:[],before:{body:false},after:{body:true}}
  ]}};
  const dto={args:['dto-fields',...pins,'server/src'],dtos:{compared:1,gaps:[],changes:[
    {key:'PUT /orders/:id',method:'save',added:[{name:'note',line:5}],removed:[]}
  ]}};
  assert.equal(fieldGroups([api]).length,1);
  assert.equal(fieldGroups([dto])[0][0].names[0],'note');
  assert.equal(fieldGroups([api,dto]).length,1);
  assert.equal(fieldGroups([dto,api])[0].length,2);
  for(const [i,value] of [[0,'request-fields'],[1,'a/c'],[2,pins[2]],[3,'c'.repeat(40)]]) {
    const args=dto.args.slice();
    args[i]=value;
    assert.equal(peerFields(api.args,args),false);
    assert.throws(()=>fieldGroups([api,{...dto,args}]));
  }
  assert.throws(()=>fieldGroups([{...api,dtos:dto.dtos}]));
  for(const change of [
    r=>r.gaps.push({key:'PUT /orders/:id'}),
    r=>r.gaps.push({key:'PUT /orders/:other'}),
    r=>r.changes.push({...r.changes[0],method:'other'}),
    r=>r.changes[0].method='other',
    r=>r.changes[0].key='PUT /orders/:key',
    r=>r.changes[0].key='POST /orders/:id',
  ]){
    const other=structuredClone(dto);
    change(other.dtos);
    assert.ok(fieldGroups([api,other]).every(g=>g.length===1));
  }
});

test('Plan groups Java paths exactly and counts a file needing attention once across units',()=>{
  const files=['src/test/java/R.java','api/src/main/java/A.java','api/src/test/java/T.java',
    'api2/src/main/java/B.java','API/src/main/java/B.java','api/src/main/java/a.xml','src/x/src/main/java/A.java'];
  const units=[
    {id:'T1',required:true,jobs:[{status:'EXECUTED_PASS'}],files:[1,2,3]},
    {id:'T2',required:true,jobs:[{status:null},{status:'INCONCLUSIVE'}],files:[2]},
    {id:'T3',required:false,jobs:[{status:null}],files:[4]},
  ];
  const view=makeContext().filePlanView({files,units,bound:true});
  const find=tag=>elements(view).find(e=>e.tagName===tag);
  const picker=find('select');
  assert.ok(picker);
  assert.equal(picker.getAttribute('aria-label'),'Java source group');
  assert.deepEqual(picker.children.slice(1).map(o=>o.textContent),[
    './ · 0 main · 1 test · 1 needs attention',
    'API/ · 1 main · 0 test · 0 need attention',
    'api/ · 1 main · 1 test · 1 needs attention',
    'api2/ · 1 main · 0 test · 0 need attention',
    'Other paths · 2 files · 2 need attention',
  ]);
  function choose(index) { picker.selectedIndex=index; picker.listeners.change(); }
  const shown=()=>elements(find('ol')).filter(e=>e.tagName==='code').map(e=>e.textContent);
  choose(3);
  assert.deepEqual(shown(),files.slice(1,3));
  const summary=elements(view).find(e=>e.getAttribute?.('role')==='status' && e.textContent.includes('api/'));
  assert.equal(summary?.tagName,'p');
  assert.match(summary.textContent,/api\/ · 1 main · 1 test · 1 needs attention/);
  const filter=elements(view).find(e=>e.getAttribute?.('type')==='checkbox');
  filter.checked=true;
  filter.listeners.change();
  assert.deepEqual(shown(),[files[2]]);
  const query=find('input');
  query.value='T1';
  query.listeners.input();
  choose(5);
  assert.deepEqual(shown(),[]);
  query.value='';
  query.listeners.input();
  assert.deepEqual(shown(),files.slice(-2));
  choose(0);
  assert.equal(summary.textContent,'');
  filter.checked=false;
  filter.listeners.change();
  assert.deepEqual(shown(),files);
});

test('Plan keeps the flat list if there is no conventional Java source group',()=>{
  const files=['src/main/kotlin/A.kt','test/java/Test.java','api/src/it/java/Test.java'];
  const view=makeContext().filePlanView({files,units:[],bound:false});
  assert.equal(elements(view).some(e=>e.tagName==='select'),false);
  assert.deepEqual(elements(view).filter(e=>e.tagName==='code').map(e=>e.textContent),files);
});

// Seen on appsmithorg/appsmith#21720. A cancelled queued job has no
// run.json, so opening its session link used to fetch a missing report.
test('a queued reviewer cancellation has no report, a started one still loads its evidence',async()=>{
  const app=makeContext();
  await new Promise(resolve=>setImmediate(resolve));
  const id='acme__shop__7~'+'b'.repeat(32);
  const job={id:'queued-1',title:'acme/shop#7',kind:'review',status:'cancelled',target:{type:'pr',id}};
  const {state,renderPr}=vm.runInContext('({state,renderPr})',app);
  app.location={hash:'#/pr/'+id};
  app.sessionStorage={getItem:()=>null};
  let reads=0;
  app.fetch=async()=>{reads++;throw Error('unexpected report request')};
  state.jobs=[job];
  await renderPr(id,{aborted:false});
  const main=app.document.getElementById('main');
  assert.equal(reads,0);
  assert.match(main.textContent,/Cancelled before review started/);
  assert.doesNotMatch(main.textContent,/Approve|Publish|EXECUTED_PASS/);
  job.started_at='2026-12-17T00:00:00Z';
  await assert.rejects(renderPr(id,{aborted:false}),/unexpected report request/);
  assert.ok(reads>0);
});

test('changing reviews removes the previous decision while loading, unlike a same-route refresh', async () => {
  const app = makeContext();
  await new Promise(resolve => setImmediate(resolve));
  const main = app.document.getElementById('main');
  main.contains = () => true;
  app.window.scrollTo = () => {};
  app.location = { hash: '#/pr/a__b__2' };
  app.AbortController = AbortController;
  app.sessionStorage = { getItem: () => null };
  app.fetch = async () => ({ ok:false, json:async () => ({error:'unavailable'}) });
  vm.runInContext("state.route='#/pr/a__b__1'; state.hasRuns=true; state.sidebarRead=Promise.resolve()", app);
  const render = vm.runInContext('render', app);
  main.replaceChildren(new Text('Run succeeded'), new Element('button'));
  const pending = render();
  assert.match(main.textContent, /Loading review.*a__b__2/);
  assert.doesNotMatch(main.textContent, /Run succeeded/);
  assert.equal(elements(main).some(el => el.tagName === 'button'), false);
  await pending;
  assert.match(main.textContent, /unavailable/);
  main.replaceChildren(new Text('Current review'));
  const refresh = render();
  assert.equal(main.textContent, 'Current review');
  await refresh;
});

test('a stale PR response cannot overwrite a newer tab on the same route', async () => {
  const app = makeContext();
  await new Promise(resolve => setImmediate(resolve));
  const main = app.document.getElementById('main');
  main.contains = () => true;
  app.location = { hash: '#/pr/a__b__1' };
  app.AbortController = AbortController;
  app.sessionStorage = { getItem: () => null };
  const requests = [];
  app.fetch = (url, opts) => url.endsWith('/progress')
    ? Promise.resolve({ok:true,json:async()=>null})
    : new Promise(resolve => requests.push({resolve, signal:opts.signal}));
  vm.runInContext('state.route=location.hash; state.hasRuns=true', app);
  const render = vm.runInContext('render', app);
  const old = render(), latest = render();
  assert.equal(requests.length,2);
  assert.ok(requests[0].signal.aborted);
  const error = message => ({ok:false,json:async()=>({error:message})});
  requests[1].resolve(error('current'));
  await latest;
  requests[0].resolve(error('obsolete'));
  await old;
  assert.match(main.textContent,/current/);
  assert.doesNotMatch(main.textContent,/obsolete/);
});

test('dashboard polling skips hidden pages, resumes once and never overlaps', async () => {
  const app = makeContext();
  let tick, resume, release, calls = 0;
  app.setInterval = callback => { tick = callback; return 1; };
  app.document.addEventListener = (event, callback) => { resume = callback; };
  app.document.removeEventListener = () => { resume = null; };
  const poll = vm.runInContext('pollVisible', app);
  app.document.hidden = true;
  const stop = poll(() => new Promise(resolve => { calls++; release = resolve; }), 2000, true);
  tick();
  assert.equal(calls,0);
  app.document.hidden = false;
  const pending = resume();
  tick();
  assert.equal(calls,1);
  release();
  await pending;
  tick();
  assert.equal(calls,2);
  release();
  stop();
  assert.equal(resume,null);
});

// A lightweight review can have answers without a formal ticket SPEC.
// A rebuilt ticket can also reuse an ID with a different meaning.
test('Coverage reads the reviewed behavior before a different or unavailable ticket', async () => {
  const app = makeContext();
  const intent = { key:'SHOP-9', source:'pr', state:'READY' };
  const spec = vm.runInContext('prSpecView', app);
  const d = {
    validation: { context_id: 'bed0', status: 'EXECUTED_PASS' },
    reviewSpec: { kind: 'requirement-unapproved', requirements: [
      { id:'AC1', given:'A selected widget.', when:'Open its menu.', then:'Copy the name.',
        evidence:{ source:'Original issue', quote:'<img> Copy widget name' } },
    ] },
    items: [
      { id:'I1', kind:'ac', acs:['AC1'], label:'CONFIRMED', text:'Recorded rule', expected:'Copy the name.',
        result:'pass', verdicts:[{unit_id:'U1', role:'technical', verdict:'pass', note:'Menu inspected.'}] },
      { id:'I2', kind:'rule', label:'INFERRED', text:'Empty selection', expected:'Hide the menu.',
        result:'cannot_determine', verdicts:[{unit_id:'U2', role:'business', verdict:'cannot_determine', note:'Empty state not shown.'}] },
    ],
  };
  for (const input of [null, {...intent, state:null}, intent]) {
    const view = await spec(input, d);
    const text = view.textContent;
    assert.match(text, /What this review checked/);
    assert.match(text, /unconfirmed/i);
    assert.doesNotMatch(text, /not built yet|review the PR again|No spec:|Approve spec/i);
    for (const field of ['A selected widget.', 'Open its menu.', 'Copy the name.', 'Recorded rule', 'U1', 'Menu inspected.',
      'Original issue', '<img> Copy widget name', 'Hide the menu.', 'Empty state not shown.', 'Inferred', 'bed0'])
      assert.ok(text.includes(field), field);
    // Closed picker options also contain expectations. Check the actual result order.
    const checks = elements(view).filter(el => el.tagName === 'article');
    assert.match(checks[0].textContent, /Hide the menu\./);
    assert.match(checks[1].textContent, /Copy the name\./);
    assert.ok(!elements(view).some(el => el.tagName === 'img'));
  }
  const latest = { state:'AWAIT_GATE_SPEC', spec_version:'a'.repeat(64), gates:{}, stages:{},
    spec:{clean:true,stats:{},features:[],questions:[],warnings:[],review_items:[],
      requirement_items:[{id:'AC1',then:'A newer expectation',evidence:{quote:'Replacement quote'}}]} };
  app.fetch = async () => ({ok:true,json:async()=>latest});
  const view = await spec(intent, d);
  const [reader] = elements(view).filter(el=>el.className === 'review-spec');
  assert.doesNotMatch(reader.textContent, /Replacement quote|A newer expectation|Approve spec/);
  assert.match(view.textContent, /Current ticket.*Replacement quote.*Approve spec/s);
  assert.equal(elements(view).filter(el => el.textContent === 'Approve spec' && el.tagName === 'button').length,1);
});

test('the paste example separates a successful status read from a successful export', () => {
  const app = makeContext();
  const { parseDeterministicAC, splitGWT } = require('../src/lib/requirements');
  const example = app.specWritingExample();
  const nodes = elements(example);
  assert.equal(example.tagName, 'details');
  assert.ok(!example.open);
  assert.equal(nodes.some(el => ['a','button','input','textarea'].includes(el.tagName)), false);
  const [block] = nodes.filter(el => el.tagName === 'pre');
  const text = block.textContent;
  const rows = parseDeterministicAC(text).map(splitGWT);
  assert.equal(rows.length, 4);
  assert.match(rows[0].when, /POST \/exports .*202.*queued/);
  assert.match(rows[0].then, /received.*hide Download/);
  for (const [index, state] of ['running', 'ready', 'failed'].entries()) {
    const ac = rows[index + 1];
    assert.match(ac.given, /report/i);
    assert.match(ac.when, /GET \/exports\/73 .*200/);
    assert.ok(ac.when.endsWith(state));
    assert.equal(ac.then.includes('show Download'), state === 'ready');
    assert.equal(ac.then.includes('hide Download'), state !== 'ready');
  }
  assert.match(rows[3].then, /error/);
  assert.match(text, /## Open question\n.*no response/);
  assert.ok(rows.every(ac => !JSON.stringify(ac).includes('no response')));
  const perPr = app.specWritingExample(73);
  assert.equal(elements(perPr).find(el => el.tagName === 'pre').textContent, text);
  assert.match(elements(perPr).find(el => el.tagName === 'summary').getAttribute('aria-label'), /PR #73/);
});

test('opening a new standalone SPEC offers an example without supplying any input', () => {
  const app = makeContext();
  vm.runInContext('state.config = {repos:[]}; renderNewTicket()', app);
  const nodes = elements(app.document.getElementById('main'));
  assert.ok(nodes.some(el => el.tagName === 'summary' && el.textContent === 'See a SPEC example'));
  assert.equal(nodes.filter(el => el.tagName === 'textarea').length, 1);
  assert.equal(nodes.find(el => el.tagName === 'textarea').value, '');
});

function openManualCheck(root) {
  const panel = elements(root).find(el => el.className === 'manual-check');
  assert.ok(panel, 'the reader can open Check by hand');
  assert.equal(elements(panel).filter(el => el.tagName === 'pre').length, 0);
  panel.open = true;
  panel.listeners.toggle();
  panel.listeners.toggle();
  return elements(panel).filter(el => el.className === 'manual-example');
}

test('manual checks keep each linked example independent of the review outcome and other requests', () => {
  const app = makeContext();
  const first = {id:'AC1', given:'The export exists', when:'Read `GET /exports/{id}`',
    then:'Show a link', evidence:{source:'PR', quote:'GET /exports/{id}'}};
  const second = {id:'AC2', given:'No file', when:'Open the result', then:'Omit the link',
    evidence:{quote:'No link'}};
  const items = [{id:'I2', kind:'rule', text:'Saved rule', acs:['AC2','AC1'], result:'pass', label:'INFERRED',
    verdicts:[{role:'business',note:'Actual answer is separate',verdict:'pass'}]}];
  const view = app.itemsView({items, reviewSpec:{kind:'requirement-unapproved',requirements:[first,second]},
    validation:{context_id:'1234abcd'}});
  const [a,b,...extra] = openManualCheck(view);
  assert.equal(extra.length,0);
  assert.match(a.textContent,/AC2.*Prepare.*No file.*Action.*Open the result.*Expect.*Omit the link/s);
  assert.doesNotMatch(a.textContent,/GET |Actual answer|Matched|Show a link/);
  assert.match(b.textContent,/GET \/exports\/\{id\}.*client/i);
  assert.match(b.textContent,/response/i);
  assert.match(b.textContent,/time.?out|times out/i);
  const [draft] = elements(a).filter(el=>el.tagName==='pre');
  assert.match(draft.textContent,/Draft.*[Ii]nferred.*1234abcd.*I2.*AC2/s);
  assert.match(draft.textContent,/\n    Given No file\n    When Open the result\n    Then Omit the link$/);
  assert.ok(!elements(view).some(el=>el.tagName==='a'||el.tagName==='button'));
  assert.match(view.textContent,/Actual answer is separate/);
});

test('manual checks distinguish the source of a rule from the source of each example', () => {
  const app = makeContext();
  const ac = {id:'AC1', given:'Signed in', when:'Read the profile', then:'Omit the field'};
  for (const label of ['INFERRED', 'CONFIRMED']) {
    for (const quote of ['', 'Return the profile']) {
      const row = {id:'I3', kind:'rule', text:'Profile fields', acs:['AC1','AC2'], label,
        result:'pass', verdicts:[]};
      const requirements = [{...ac, kind:'inferred', evidence:{quote}}, {...ac, id:'AC2', evidence:{quote}}];
      const view = app.itemsView({items:[row], reviewSpec:{requirements}});
      const [first, second] = openManualCheck(view);
      const sources = elements(view).filter(el => el.tagName === 'blockquote');
      assert.match(sources[0].textContent, /AC1 · Inferred criterion/);
      assert.doesNotMatch(sources[1].textContent, /Inferred/);
      assert.ok(view.textContent.includes('Source label · ' + label));
      for (const [card, expected] of [
        [first, label === 'INFERRED' ? 'Inferred rule and criterion' : 'Inferred criterion'],
        [second, label === 'INFERRED' ? 'Inferred rule' : ''],
      ]) {
        const heading = elements(card).find(el => el.tagName === 'span')?.textContent || '';
        const draft = elements(card).find(el => el.tagName === 'pre').textContent.split('\n')[0];
        for (const text of [heading, draft]) {
          if (expected) assert.ok(text.includes(expected));
          else assert.doesNotMatch(text, /Inferred/);
          if (card === second) assert.doesNotMatch(text, /criterion/);
          assert.equal(text.includes('No source quote'), !quote);
        }
      }
    }
  }
});

test('the same manual example uses the captured formal source and the selected standalone requirement', () => {
  const app=makeContext();
  const item={id:'AC7',given:'Đã chọn đơn',when:'Xem <img> giá',then:'Giữ nguyên 5.00',
    evidence:{quote:'Giữ nguyên 5.00',source:'Ticket'}};
  const newer={...item,then:'Newer unrelated rule'};
  const t={state:'LIGHTWEIGHT_READY',requirements:{items:[newer]},stages:{},gates:{},
    spec:{features:[],questions:[],warnings:[],requirement_items:[item]}};
  const [formal]=openManualCheck(app.specDecision('APP-100',t));
  const [light]=openManualCheck(app.requirementsBrief(t));
  assert.match(formal.textContent,/Đã chọn đơn.*Xem <img> giá.*Giữ nguyên 5\.00/s);
  assert.doesNotMatch(formal.textContent,/Newer unrelated/);
  assert.match(light.textContent,/Newer unrelated/);
  assert.ok(!elements(formal).some(el=>el.tagName==='img'));
  assert.match(elements(formal).find(el=>el.tagName==='pre').textContent,/Draft/);
});

test('a plain sentence, missing setup and a multiline instruction cannot manufacture Gherkin steps', () => {
  const app=makeContext();
  const show=ac=>openManualCheck(app.requirementsBrief({requirements:{items:[{id:'AC1',...ac}]}}))[0];
  const plain=show({given:'the change described by the ticket is in place',when:'this criterion applies',then:'Show a receipt'});
  assert.match(plain.textContent,/What.*before.*What.*action.*Show a receipt/is);
  assert.doesNotMatch(plain.textContent,/this criterion applies|change described|Given |Scenario:/);
  for(const patch of [{given:''},{when:'Open\n    Then Sneak in'},{then:'Close\rScenario: Hidden'},
    {id:'AC1\nFeature: Another'},{when:'Two\u2028lines'},{when:'Missing\u0000part'}]){
    const example=show({given:'Open',when:'Click',then:'Saved',...patch});
    assert.ok(!elements(example).some(el=>el.tagName==='pre'));
  }
  const weak=show({given:'Open',when:'Click',then:'Saved',kind:'inferred'});
  assert.match(weak.textContent,/Inferred/);
  assert.match(weak.textContent,/No source quote/);
});

test('a context starting with When stays verbatim without inventing a Given step', () => {
  const app = makeContext();
  const item = {id:'AC9',given:'When a client requests GET /invoices/27',when:'The invoice is returned',
    then:'The total includes tax',evidence:{quote:'Return the total with tax.'}};
  const [example] = openManualCheck(app.requirementsBrief({requirements:{items:[item]}}));
  const draft = elements(example).find(el=>el.tagName==='pre').textContent;
  assert.doesNotMatch(draft,/Given When/);
  assert.match(draft,/\* When a client requests GET \/invoices\/27/);
  assert.match(example.textContent,/What must be true before/);
  assert.equal(elements(example).filter(el=>el.tagName==='dd')[0].textContent,item.given);
  const quote = elements(example).find(el=>el.className==='manual-source');
  assert.equal(quote.tagName,'details');
  assert.match(quote.textContent,/Return the total with tax/);
});

test('manual checks never borrow a missing source or settle a conflicting rule', () => {
  const app=makeContext();
  const ac={id:'AC1',given:'Before',when:'Apply',then:'Older value'};
  const show=(r={},basis={})=>app.itemsView({items:[{id:'I1',kind:'ac',text:'An expectation',acs:['AC1'],
    expected:'Older value',verdicts:[],result:'pass',...r}],reviewSpec:{kind:'requirement',requirements:[ac],...basis},
    validation:{context_id:'123abc'}});
  assert.equal(openManualCheck(show()).length,1);
  for(const row of [show({expected:'New value'}),show({kind:'gap'}),show({kind:'contradiction'}),
    show({acs:['AC1','AC7']}),show({acs:[]}),show({}, {unavailable:'requirements'}),
    show({}, {requirements:[ac,{...ac,then:'Second definition'}]})]){
    assert.ok(!elements(row).some(el=>el.className==='manual-check'));
  }
});

function openTestPlan(view) {
  const fold = elements(view).find(el => el.className === 'test-plan');
  assert.ok(fold, 'Plan a manual test is available');
  assert.equal(elements(fold).filter(el => el.dataset?.criterion).length, 0);
  fold.open = true;
  fold.listeners.toggle();
  fold.listeners.toggle();
  const all = () => elements(fold);
  const by = label => all().find(el => el.getAttribute('aria-label') === label);
  const click = label => {
    const btn = by(label);
    assert.ok(btn, label);
    assert.equal(btn.tagName, 'button');
    assert.equal(btn.getAttribute('type'), 'button');
    btn.listeners.click();
  };
  return { fold, by, click, sheet: () => all().find(el => el.className === 'test-sheet')?.textContent };
}

test('a reader can plan an API failure, repeat a poll and change the branch without joining alternatives by ID', () => {
  const app = makeContext();
  const items = ['Queued', 'Keep waiting', 'Offer download', 'Explain failure'].map((then,i) => ({
    id:'AC'+(i+1), given:i ? 'Request 13' : 'Valid dates',
    when:['POST /exports returns 202', 'GET /exports/13 returns running',
      'GET /exports/13 returns ready', 'GET /exports/13 returns failed'][i], then, evidence:{quote:'Export rule '+i},
  }));
  const {click,by,sheet} = openTestPlan(app.requirementsBrief({key:'TASK-21', state:'LIGHTWEIGHT_READY', requirements:{items}}));
  assert.equal(sheet(), undefined);
  for (const id of [1,4,2,2]) click('Add AC'+id);
  assert.match(sheet(), /TASK-21.*[Vv]ersion.*[Uu]navailable/s);
  assert.match(sheet(), /AC1.*AC4.*AC2.*AC2/s);
  assert.doesNotMatch(sheet(), /Offer download|AC3|Matched/);
  click('Move step 2 down');
  click('Move step 4 up');
  assert.match(sheet(), /Queued.*Keep waiting.*Keep waiting.*Explain failure/s);
  assert.match(sheet(), /GET \/exports\/13 returns failed.*Explain failure/s);
  assert.match(sheet(), /response.*client/is);
  assert.match(sheet(), /Observed.*Evidence/s);
  assert.match(sheet(), /test data/i);
  const search = by('Find a test example');
  search.value = 'no matching example';
  search.listeners.input();
  assert.match(sheet(), /AC1.*AC2.*AC2.*AC4/s);
  click('Remove step 3');
  assert.match(sheet(), /AC1.*AC2.*AC4/s);
  assert.equal(sheet().match(/AC2/g).length, 1);
  for (let i = 0; i < 3; i++) click('Remove step 1');
  assert.equal(sheet(), undefined);
});

test('a saved review shows unlinked assumptions separately without borrowing a URL, match or confirmation', () => {
  const app = makeContext();
  const details = {
    items:[{id:'I2', kind:'rule', acs:['AC1','AC2'], label:'INFERRED', text:'Sample', result:'pass'},
      {id:'I4', kind:'rule', acs:['AC2'], label:'CONFIRMED', text:'Second', result:'pass'}],
    reviewSpec:{kind:'requirement-unapproved', requirements:[
      {id:'AC1', given:'Sign in', when:'GET /me', then:'See the profile', evidence:{quote:'GET /me'}},
      {id:'AC2', given:'No ID', when:'Map response', then:'No property', evidence:{quote:'Omit the ID'}},
      {id:'AC9', given:'No ID', when:'Read DTO', then:'Field is null', kind:'inferred'},
    ]}, validation:{context_id:'a0d9b06aeb02ae54', complete:false},
  };
  const {fold,click,sheet} = openTestPlan(app.itemsView(details));
  assert.equal(elements(fold).filter(el => el.className === 'test-choice').length, 3);
  click('Add AC9');
  assert.match(sheet(), /a0d9b06aeb02ae54/);
  assert.match(sheet(), /Unconfirmed/);
  assert.match(sheet(), /[Ii]ncomplete/);
  assert.match(sheet(), /No linked review item/);
  assert.match(sheet(), /Inferred criterion/);
  assert.match(sheet(), /No source quote/);
  assert.doesNotMatch(sheet(), /GET|I2|I4|Matched|Approved|Inferred rule/);
  click('Add AC2');
  assert.match(sheet(), /Inferred rule/);
  assert.match(sheet(), /I2/);
  assert.match(sheet(), /I4/);
  assert.match(sheet(), /Omit the ID/);
  assert.doesNotMatch(sheet(), /GET|Matched|Approved/);
  assert.equal(details.items.length, 2);
});

test('client flow pairs each outcome with the selected next setup, including repeated checks and changed branches', () => {
  const app = makeContext();
  const items = ['Receipt only','Wait','Show download','Explain failure'].map((then,i)=>({
    id:'AC'+(i+1), given:['Valid dates','A job ID','A ready report','A stopped job'][i],
    when:['POST /exports returns 202','GET /jobs/7 returns running','Read status ready','Read status failed'][i],
    then, evidence:{quote:'Source '+i},
  }));
  const {click,by,fold,sheet} = openTestPlan(app.requirementsBrief({key:'QA-4',state:'LIGHTWEIGHT_READY',requirements:{items}}));
  const transitions = () => elements(fold).filter(e => e.className === 'test-transition').map(e=>e.textContent);
  for (const id of [1,2,2,4]) click('Add AC'+id);
  const off = sheet();
  assert.equal(transitions().length, 0);
  assert.equal(by('Client flow').getAttribute('aria-pressed'), 'false');
  click('Client flow');
  assert.equal(by('Client flow').getAttribute('aria-pressed'), 'true');
  assert.match(sheet(), /Receipt only.*Before step 2 · AC2.*A job ID.*2\. AC2.*Wait.*Before step 3 · AC2.*A job ID/s);
  assert.match(sheet(), /Before step 4 · AC4.*A stopped job.*Explain failure.*End of this path/s);
  assert.doesNotMatch(sheet(), /Show download|A ready report/);
  assert.equal(sheet().match(/HTTP status and fields/g).length, 4);
  assert.equal(sheet().match(/Client display or action/g).length, 4);
  assert.equal(sheet().match(/Value or evidence to continue/g).length, 3);
  assert.equal(transitions().length, 4);
  assert.match(transitions()[2], /Before step 4 · AC4.*A stopped job/);
  click('Client flow');
  assert.equal(sheet(), off);
  click('Client flow');
  click('Remove step 4');
  click('Add AC3');
  click('Move step 4 up');
  assert.match(transitions()[1], /Before step 3 · AC3.*A ready report/);
  assert.match(transitions()[2], /Before step 4 · AC2.*A job ID/);
  assert.match(transitions()[3], /End of this path/);
  assert.doesNotMatch(sheet(), /Explain failure|A stopped job/);
  assert.match(sheet(), /No test has run/);
  assert.match(sheet(), /no reply/i);
  assert.match(sheet(), /Source 2/);
  for (let i=0; i<4; i++) click('Remove step 1');
  assert.equal(sheet(), undefined);
  click('Add AC1');
  assert.equal(transitions().length, 0);
  assert.equal(by('Client flow').getAttribute('aria-pressed'), 'false');
});

test('client flow flags missing setup, inferred rules and gaps without inventing a request or a connection', () => {
  const app = makeContext();
  const record = {
    items:[{id:'I1',kind:'rule',label:'INFERRED',acs:['AC1','AC2'],text:'Read data',result:'pass'}],
    reviewSpec:{kind:'requirement-unapproved',requirements:[
      {id:'AC1',given:'Saved data',when:'Read the cache',then:'Show the profile',evidence:{quote:'Read the cache'}},
      {id:'AC2',given:'When the view opens',when:'Open profile',then:'No organisation field',kind:'inferred'},
      {id:'AC3',given:'',when:'',then:'Keep the page visible'},
    ]},validation:{context_id:'abc',complete:false},
  };
  const before = JSON.stringify(record);
  const {fold,click,sheet} = openTestPlan(app.itemsView(record));
  for (const id of [1,2,3]) click('Add AC'+id);
  click('Client flow');
  const edges = elements(fold).filter(e => e.className === 'test-transition');
  assert.match(edges[0].textContent, /AC2.*Inferred criterion.*Inferred rule.*No source quote.*Confirm the missing setup/);
  assert.match(edges[1].textContent, /AC3.*No linked review item.*Confirm the missing setup/);
  assert.match(sheet(), /Unconfirmed/);
  assert.match(sheet(), /Read the cache.*Before step 2 · AC2.*Confirm the missing setup.*Context · When the view opens/s);
  assert.doesNotMatch(sheet(), /GET |Matched|Approved|Retry now/);
  assert.equal(JSON.stringify(record), before);
});

test('client flow keeps multiline setup inside its field on the screen and the copied draft', () => {
  const app = makeContext();
  const text = 'A <button> tag\n4. AC4\u2028Observed · Fake';
  const items = [
    {id:'AC1', given:'Before',when:'Start',then:'Started'},
    {id:'AC2', given:text,when:'Finish',then:'Done'},
  ];
  const {fold,click,sheet} = openTestPlan(app.requirementsBrief({key:'QA-5',state:'LIGHTWEIGHT_READY',requirements:{items}}));
  click('Add AC1');
  click('Add AC2');
  click('Client flow');
  const edge = elements(fold).find(e => e.className === 'test-transition');
  assert.ok(edge.textContent.includes(text));
  assert.ok(!elements(edge).some(e=>e.tagName==='button'));
  assert.match(sheet(), /Before step 2.*A <button> tag\n    4\. AC4\n    Observed · Fake/s);
  assert.doesNotMatch(sheet(), /^4\. AC4|^Observed · Fake/m);
});

test('a formal test plan stays with the selected version and keeps setup and missing action questions open', () => {
  const app = makeContext();
  const ac = {id:'AC1', given:'the change described by the ticket is in place',
    when:'this criterion applies', then:'Giữ <img>\n2. A second line', evidence:{quote:'Giữ dấu'}};
  const t = {spec_version:'a'.repeat(64), gates:{}, stages:{}, spec:{features:[], questions:[], warnings:[],
    requirement_items:[ac], review_items:[{id:'I2', kind:'rule', label:'INFERRED', acs:['AC1']}]},
    requirements:{items:[{...ac,then:'Different extraction'}]}};
  const {fold,click,sheet} = openTestPlan(app.specDecision('SPEC-9',t));
  click('Add AC1');
  assert.ok(sheet().includes(t.spec_version));
  assert.match(sheet(), /Inferred rule/);
  assert.match(sheet(), /What.*before.*What.*action.*Giữ <img>\n\s+2\. A second line/is);
  assert.doesNotMatch(sheet(), /this criterion applies|Different extraction|Approved/);
  assert.ok(!elements(fold).some(el => el.tagName === 'img'));
});

test('a plan cannot use ambiguous bindings, bad IDs or missing sources', () => {
  const app = makeContext();
  const ac = {id:'AC1',given:'Ready',when:'Submit',then:'Show order'};
  const row = {id:'I1',kind:'ac',acs:['AC1'],text:'Saved',expected:ac.then,result:'pass'};
  const present = (requirements, patch = {}, unavailable) => elements(app.itemsView({items:[{...row,...patch}],
    validation:{context_id:'f'.repeat(16)},reviewSpec:{requirements,unavailable}})).some(el => el.className === 'test-plan');
  assert.equal(present([ac]),true);
  assert.equal(present([ac,ac]),false);
  assert.equal(present([ac],{},'items'),false);
  assert.equal(present([ac],{},'requirements'),false);
  assert.equal(present([ac],{expected:'Unrelated'}),false);
  assert.equal(present([ac],{acs:['AC1','AC5']}),false);
  assert.equal(present([ac,{...ac,id:'AC2\nFake'}]),false);
  assert.equal(present([]),false);
});

test('a reader can search by setup, keep conflicting sources and see where the expected result came from', () => {
  const app = makeContext();
  const criteria = [{id:'AC1', given:'When calling GET /me', when:'Read profile', then:'Show the user',
    evidence:{source:'PR description',quote:'See name'}}, {id:'AC2',then:'Show sign in'}];
  const items = ['contradiction','gap'].map((kind,i) => ({kind,id:'I'+i,acs:['AC1'],text:'Open question'}));
  const {fold,by,click,sheet} = openTestPlan(app.itemsView({reviewSpec:{requirements:criteria},items,
    validation:{context_id:'c'.repeat(16),drift:['new version']}}));
  const search = by('Find a test example');
  search.value = 'GET /me';
  search.listeners.input();
  assert.deepEqual(elements(fold).filter(e => e.className === 'test-choice' && !e.hidden).map(e => e.dataset.criterion),['AC1']);
  click('Add AC1');
  assert.match(sheet(), /Conflicting rules.*Missing rule/s);
  assert.match(sheet(), /Check setup/);
  assert.match(sheet(), /Historical/);
  assert.match(sheet(), /Evidence.*PR description.*See name/s);
  assert.ok(sheet().indexOf('Show the user') < sheet().indexOf('c'.repeat(16)));
});

test('moving a step keeps keyboard focus in the updated sequence', () => {
  const app = makeContext();
  const items = [1,2,3].map(n => ({id:'AC'+n,then:'Step '+n}));
  const {by,click,fold} = openTestPlan(app.requirementsBrief({state:'LIGHTWEIGHT_READY',requirements:{items}}));
  for (const ac of items) click('Add '+ac.id);
  click('Move step 3 up');
  assert.equal(app.document.activeElement,by('Move step 2 up'));
  click('Move step 2 up');
  assert.ok(elements(fold).includes(app.document.activeElement));
  assert.notEqual(app.document.activeElement,by('Remove step 1'));
  click('Remove step 1');
  assert.ok(elements(fold).includes(app.document.activeElement));
  const search = by('Find a test example');
  search.value = 'No match';
  search.listeners.input();
  click('Remove step 1');
  click('Remove step 1');
  assert.equal(app.document.activeElement,search);
});

test('a SPEC answer opens its own source without interpreting a quote as markup', async () => {
  const app=makeContext();
  const note={role:'technical',unit_id:'U1',verdict:'cannot_determine',note:'Original invoice unavailable.',
    before:{status:'changed',text:'Used to charge once.'}, evidence:[
      {kind:'code',revision:'base',path:'bill.js',start_line:5,end_line:6,quote:'<img> bill()'},
      {kind:'input',path:'review-items',start_line:3,end_line:3,quote:'<img> charge once'}]};
  const d={id:'shop__bill__5',validation:{context_id:'abc1'},reviewSpec:{},items:[{
    id:'I3',kind:'ac',text:'Charge once.',result:'cannot_determine',verdicts:[note]}]};
  const draw=()=>app.itemsView(d);
  const root=draw();
  assert.match(root.textContent,/Original invoice unavailable/);
  assert.match(root.textContent,/Used to charge once/);
  const more=elements(root).find(el=>el.className==='check-evidence');
  assert.ok(more);
  assert.ok(!elements(more).some(el=>el.tagName==='button'));
  more.open=true;
  more.listeners.toggle({currentTarget:more});
  more.listeners.toggle({currentTarget:more});
  assert.ok(!elements(more).some(el=>el.tagName==='img'));
  assert.match(more.textContent,/<img> charge once/);
  const buttons=elements(more).filter(el=>el.tagName==='button');
  assert.equal(buttons.length,1);
  let url;
  app.fetch=async request=>{url=new URL(request,'http://localhost'); return {ok:false,json:async()=>({error:'Stale source context'})};};
  await buttons[0].listeners.click();
  assert.equal(url.searchParams.get('revision'),'base');
  assert.equal(url.searchParams.get('context'),'abc1');
  assert.match(more.textContent,/Stale source context/);
  note.evidence=[];
  assert.match(draw().textContent,/No citations recorded/);
  note.evidence=null;
  assert.match(draw().textContent,/Could not match/);
  delete note.evidence;
  d.reviewSpec.citationsUnavailable=true;
  note.evidence=[{kind:'code',path:'unbound.js',quote:'not a verified reference'}];
  const legacy=draw();
  assert.match(legacy.textContent,/Citations unavailable/);
  assert.ok(!elements(legacy).some(el=>el.className==='check-evidence'));
});

test('Items prioritizes uncertainty and keeps each original answer without implying agreement', () => {
  const app = makeContext();
  const items = ['pass','not_applicable','not_graded','fail','cannot_determine','pass'].map((result,i) => ({
    id:'I'+i,kind:'ac',text:'Original '+i,expected:'Expectation '+i,risk:'normal',result,
    verdicts: result === 'not_graded' ? [] : [{unit_id:'B1',role:'business',verdict:result,note:'Note '+i}],
  }));
  items[5].verdicts.push({unit_id:'B1',role:'technical',verdict:'cannot_determine',note:'No runtime trace.'});
  const view = app.h('div',{},app.itemsView({items,reviewSpec:{kind:'requirement',requirements:[]},validation:{context_id:'cafe'}}));
  const text = view.textContent;
  for (const phrase of ['Not graded','Not applicable','Unclear','Mismatch','Mixed answers','No runtime trace.', 'Note 5'])
    assert.ok(text.includes(phrase),phrase);
  for (const i of [2,3,4,5]) assert.ok(text.indexOf('Expectation '+i)<text.indexOf('Expectation 0'));
  assert.equal(elements(view).filter(el=>el.tagName==='article').length,items.length);
  assert.match(app.itemsView({items:[],validation:{}}).textContent,/No review items/);
  assert.match(app.itemsView({items,validation:{complete:false}}).textContent,/did not finish successfully/);
  assert.match(app.itemsView({items,validation:{drift:['input changed']}}).textContent,/historical/);
});

// The text search for AC1 also finds AC10, comments and other mentions.
// Use the links from this review, even when two examples sound identical.
function filterRequirements(app, extra = []) {
  const shared = {id:'AC1',given:'The user has an export',when:'GET /exports',then:'Show the download'};
  const requirements = [shared, {...shared,id:'AC10',given:'A guest'},
    {id:'AC2',kind:'inferred',then:'Empty <b>message</b>',evidence:{source:'PR',quote:'No files'}}];
  const items = [
    {id:'I1',kind:'rule',acs:['AC1','AC10'],text:'Shared rule',result:'pass',verdicts:[
      {verdict:'pass',note:'Allowed'}, {verdict:'cannot_determine',note:'Unknown client'}]},
    {id:'I2',kind:'gap',acs:['AC1'],text:'Missing condition',result:'cannot_determine'},
    {id:'I3',kind:'ac',acs:['AC10'],text:'Also mentions AC1',expected:shared.then,result:'fail'},
    ...extra,
  ];
  const view = app.itemsView({items,reviewSpec:{kind:'requirement-unapproved',requirements},
    validation:{drift:['new ticket']}});
  const by = name => elements(view).find(e => e.getAttribute('aria-label') === name);
  const picker = by('Read by requirement');
  assert.ok(picker);
  const choose = id => { picker.value=id; picker.listeners.change(); };
  const visible = () => elements(view).filter(e => e.tagName === 'article' && !e.hidden).map(e => e.dataset.item);
  const status = () => elements(view).find(e => e.className === 'check-totals' && e.getAttribute('role') === 'status').textContent;
  return {view,by,picker,choose,visible,status};
}

test('read by requirement isolates the exact items and preserves competing answers', () => {
  const {view,picker,choose,visible,status} = filterRequirements(makeContext());
  assert.deepEqual(visible(),['I3','I1','I2']);
  assert.deepEqual(picker.children.map(e => e.getAttribute('value')),['','AC1','AC10','AC2']);
  assert.match(picker.textContent,/AC1.*Show the download/);
  choose('AC1');
  assert.deepEqual(visible(),['I1','I2']);
  assert.match(status(),/2 of 3 shown/);
  assert.match(status(),/1 matched/);
  assert.match(status(),/1 unclear/);
  assert.doesNotMatch(status(),/mismatch/);
  const item = elements(view).find(e => e.dataset.item === 'I1');
  assert.match(item.textContent,/Mixed answers.*Unknown client.*Allowed/s);
  const notes = elements(item).find(e => e.tagName === 'details');
  notes.open=true;
  choose('AC10');
  assert.deepEqual(visible(),['I3','I1']);
  assert.match(status(),/1 mismatch/);
  assert.doesNotMatch(status(),/unclear/);
  assert.match(view.textContent,/Unconfirmed at review time.*historical/s);
  choose('');
  assert.deepEqual(visible(),['I3','I1','I2']);
  assert.ok(notes.open);
});

test('an unlinked requirement keeps its own source and uncertainty without inheriting a result', () => {
  const {view,choose,visible,status} = filterRequirements(makeContext());
  choose('AC2');
  assert.deepEqual(visible(),[]);
  assert.match(status(),/No review item links to this requirement/);
  assert.doesNotMatch(status(),/matched|unclear|mismatch|No matches/i);
  const detail = elements(view).find(e => e.className === 'requirement-detail');
  assert.match(detail.textContent,/Inferred criterion/);
  assert.match(detail.textContent,/Empty <b>message<\/b>/);
  assert.match(detail.textContent,/No files/);
  assert.ok(!elements(view).some(e => e.tagName === 'b'));
  choose('AC1');
  assert.doesNotMatch(detail.textContent,/No files/);
  assert.match(detail.textContent,/The user has an export/);
  assert.match(detail.textContent,/GET \/exports/);
  assert.match(detail.textContent,/No source quote/);
  assert.match(detail.textContent,/Show the download/);
});

test('search narrows the chosen requirement and updates visible counts without changing the manual plan', () => {
  const extra = Array.from({length:6},(_,i) => ({id:'B'+i,kind:'boundary',acs:[],text:'Unknown client',result:'pass'}));
  const {view,by,choose,visible,status} = filterRequirements(makeContext(),extra);
  const {click,sheet} = openTestPlan(view);
  click('Add AC1');
  const original = sheet();
  const search = by('Filter review items');
  const type = term => { search.value=term; search.listeners.input(); };
  choose('AC1');
  type('unknown CLIENT');
  assert.deepEqual(visible(),['I1']);
  const heading = elements(view).find(e => e.tagName === 'h3' && e.textContent.includes('closer look'));
  assert.equal(heading.textContent,'Needs a closer look · 1');
  assert.match(status(),/1 of 9 shown.*1 matched/);
  type('missing condition');
  assert.deepEqual(visible(),['I2']);
  assert.match(status(),/1 unclear/);
  const mixed = elements(view).find(e => e.tagName === 'p' && e.textContent.includes('mixed answers'));
  assert.ok(!mixed || mixed.hidden);
  type('archived');
  assert.deepEqual(visible(),[]);
  assert.match(status(),/No matches/);
  choose('AC10');
  assert.equal(search.value,'');
  assert.deepEqual(visible(),['I3','I1']);
  choose('');
  assert.equal(visible().length,9);
  assert.equal(sheet(),original);
});

test('ambiguous requirement or item links leave the original results readable without a selector', () => {
  const app = makeContext();
  const ac = {id:'AC1',then:'Visible'};
  const row = {id:'I1',kind:'ac',acs:['AC1'],expected:'Visible',result:'pass'};
  const present = (requirements, items, unavailable) => {
    const view = app.itemsView({items,reviewSpec:{requirements,unavailable}});
    assert.equal(elements(view).filter(el => el.tagName === 'article').length,items.length);
    return elements(view).some(el => el.getAttribute('aria-label') === 'Read by requirement');
  };
  assert.ok(present([ac],[row]));
  assert.ok(!present([ac],[row],'requirements'));
  assert.ok(!present([ac,ac],[row]));
  assert.ok(!present([ac],[row,row]));
  for (const patch of [{expected:'Drift'},{acs:[]},{acs:['AC2']},{acs:['AC1','AC1']},{acs:'AC1'},{id:''}])
    assert.ok(!present([ac],[{...row,...patch}]));
});

test('a late ticket response leaves the reader at their selected requirement', async () => {
  const app = makeContext();
  const {document} = app;
  const {state} = vm.runInContext('({state})', app);
  app.AbortController = AbortController;
  state.hasRuns = true;
  state.route = '#/pr/old';
  app.location = {hash:state.route};
  const tab = document.getElementById('sub-0');
  tab.focus = () => { document.activeElement=tab; };
  const {view,picker} = filterRequirements(app);
  document.getElementById('main').contains = el => elements(view).includes(el);
  document.querySelector = selector => selector === '.review-spec:focus-within' && document.activeElement === picker ? view : null;
  for (const interacted of [true,false]) {
    let finish;
    app.renderPr = () => new Promise(resolve => { finish=resolve; });
    state.tabFocus = {hash:state.route,id:'sub-0'};
    document.activeElement = document.body;
    const pending = app.render();
    if (interacted) picker.focus();
    finish();
    await pending;
    assert.equal(document.activeElement,interacted ? picker : tab);
    assert.equal(state.tabFocus,null);
  }
});

test('a single direct check already shows its example and keeps the source a disclosure away', () => {
  const app = makeContext();
  const requirements = [{id:'AC1',given:'In progress',when:'Refresh',then:'Wait',evidence:{source:'PR',quote:'Keep waiting'}}];
  const direct = {id:'I1',kind:'ac',label:'CONFIRMED',acs:['AC1'],expected:'Wait',result:'pass',text:'Wait'};
  const other = {id:'I2',kind:'rule',acs:[],text:'Separate concern',result:'fail'};
  const view = app.itemsView({items:[direct,other],reviewSpec:{requirements}});
  const picker = elements(view).find(e => e.getAttribute('aria-label') === 'Read by requirement');
  picker.value='AC1';
  picker.listeners.change();
  const detail = elements(view).find(e => e.className === 'requirement-detail');
  assert.ok(detail.hidden || !detail.textContent);
  const only = elements(view).find(e => e.tagName === 'article' && !e.hidden);
  assert.match(only.textContent,/Wait.*In progress.*Refresh.*Keep waiting/);
  assert.ok(elements(view).some(e => e.tagName === 'h3' && e.textContent.includes('Expected behavior')));
});

test('review rules keep all conditions and fall back to the exact saved wording', () => {
  const app = makeContext();
  const result = 'shipping_cost=Free, taxes=Included';
  const first = {id:'I1',kind:'rule',label:'INFERRED',result:'pass',expected:result,
    text:'R1 (Delivery): when zone ∈ {North AND West} AND speed ∈ {Standard} → '+result};
  const items = [first, {...first,id:'I2',kind:'gap',text:'What about express?'},
    {...first,id:'I3',kind:'contradiction',text:'Two prices apply.'},
    {...first,id:'I4',text:'A different legacy format.'}];
  const view = app.itemsView({items});
  const entries = elements(view).filter(el=>el.tagName === 'article');
  const body = entries[0].children[1];
  const shown = body.children.filter(el=>el.tagName!=='details').map(el=>el.textContent).join(' ');
  for (const part of ['Delivery','North AND West','Standard','shipping cost','Free','taxes','Included'])
    assert.ok(shown.includes(part),part);
  assert.match(entries[1].textContent,/Missing rule.*What about express/);
  assert.match(entries[2].textContent,/Conflicting rules.*Two prices apply/);
  assert.match(entries[3].textContent,/A different legacy format/);
});

test('the review stays readable during a ticket fetch and on failure', async () => {
  const app = makeContext();
  let reject;
  app.fetch = () => new Promise((_,fail) => { reject = fail; });
  const host = app.h('div',{});
  const pending = app.prSpecView({key:'ABC-1',state:'READY'},{
    reviewSpec:{unavailable:'items'},validation:{context_id:'c0de'},
    items:[{id:'I1',result:'fail',verdicts:[{unit_id:'U1',role:'business',verdict:'fail',note:'Wrong price.'}]}],
  },host);
  assert.match(host.textContent,/could not be verified.*Wrong price.*Loading current ticket/s);
  reject(Error('offline'));
  await pending;
  assert.match(host.textContent,/Wrong price.*Could not load.*Retry/s);
  assert.equal(host.textContent.match(/Wrong price/g).length,1);
  assert.doesNotMatch(host.textContent,/Approve spec|Loading current/);
});

test('Coverage skips the ticket request when detail already found no ticket run', async () => {
  const app = makeContext();
  let reads = 0;
  app.fetch = async () => { reads++; throw Error('missing'); };
  const spec = vm.runInContext('prSpecView', app);
  const intent = { key:'CAMEL-28318', source:'ticket', state:null };
  assert.match((await spec(intent,{})).textContent,/not built yet/);
  assert.equal(reads,0);
  await spec({...intent,state:'READY'},{});
  assert.equal(reads,1);
});

test('saving preferences skips untouched fields even when the browser normalized their value', () => {
  const field = vm.runInContext('settingField', makeContext());
  const { input, read } = field({ key: 'ARW_MAX_CALLS', title: 'Calls', type: 'number', source: '.env', value: 'invalid', help: '' });
  input.value = '';
  assert.equal(read(), undefined);
  input.value = '25';
  input.listeners.input();
  assert.equal(read(), '25');
});

test('settings cover the registry, separate file values from overrides and search by intent', () => {
  const ctx = makeContext();
  const { settingsMeta, matchesSetting, settingChangeText } = vm.runInContext('({ settingsMeta, matchesSetting, settingChangeText })', ctx);
  const { ENV_SETTINGS, ESSENTIAL_KEYS } = require('../src/lib/settings');
  const rows = ENV_SETTINGS.filter(s => s.key !== 'ARW_PRESET').map(s => settingsMeta({ ...s, essential: ESSENTIAL_KEYS.includes(s.key), source: 'default' }));
  assert.ok(rows.every(r => r.title && r.group && matchesSetting(r, r.key, 'all')));
  for (const key of ['ARW_MAX_CALLS', 'ARW_MAX_INPUT_TOKENS']) {
    const row = rows.find(r => r.key === key);
    assert.equal(row.group, 'Cost & limits');
    assert.ok(matchesSetting(row, 'chi phí', 'all'));
    assert.ok(matchesSetting(row, 'chi phi', 'all'));
    assert.ok(!matchesSetting(row, '', 'custom'));
    assert.ok(matchesSetting({ ...row, source: '.env', value: '123' }, '', 'custom'));
    assert.ok(!matchesSetting({ ...row, source: '.env', value: row.default }, '', 'custom'));
    const shadow = { ...row, source: 'environment (overrides .env)', value: '123' };
    assert.ok(matchesSetting(shadow, '', 'environment'));
    assert.ok(!matchesSetting(shadow, '', 'custom'));
  }
  assert.equal(settingChangeText({ type: 'secret' }, 'never-render-me'), 'Replace secret');
  assert.equal(settingChangeText({ type: 'secret' }, null), 'Clear secret');
});

test('Evidence repair shows known graph membership separately for each role',()=>{
  const {evidenceRepairPanel}=vm.runInContext('({evidenceRepairPanel})',makeContext());
  const {summary}=require('../src/lib/evidence-integrity');
  const evidenceRepair=summary([{id:'F1',integrity_version:2,before:0,after:2,
    supports_before:3,counter_before:1,supports:2,counter:1,candidates:1,
    diagnostics:[{code:'INVALID_ID_REMOVED',level:'info',count:4}]}]);
  const text=evidenceRepairPanel({findings:[],evidenceRepair},()=>{}).textContent;
  assert.match(text,/Support IDs in graph0 of 3\? of 2/);
  assert.match(text,/Counter IDs in graph0 of 1\? of 1/);
  assert.match(text,/count is unknown/);
});

test('Evidence repair separates legacy losses, corrections, and unavailable finding links',()=>{
  const {evidenceRepairPanel}=vm.runInContext('({evidenceRepairPanel})',makeContext());
  const {summary}=require('../src/lib/evidence-integrity');
  const evidenceRepair=summary([
    {id:'<removed>',warning:'FINDING_REMOVED',diagnostics:[{code:'FINDING_REMOVED',level:'warning',count:1}]},
    {id:'F2',warning:'KNOWN_REFERENCE_LOST',known_removed:2,supports:1,candidates:2},
    {id:'F3',invalid_removed:3,diagnostics:[{code:'INVALID_ID_REMOVED',level:'info',count:3}]}
  ]);
  const panel=evidenceRepairPanel({findings:[{id:'F2'}],evidenceRepair},()=>{});
  assert.match(panel.textContent,/2 findings to inspect/);
  assert.match(panel.textContent,/Prior linkage unknown/);
  assert.match(panel.textContent,/Known IDs removed: 2/);
  assert.match(panel.textContent,/<removed>/);
  assert.match(panel.textContent,/Repair details/);
  assert.equal(panel.textContent.match(/Inspect finding/g).length,1);
  assert.equal(panel.textContent.match(/Repair history/g).length,3);
});

test('Calls separates requested and returned quote overlaps and marks missing results',()=>{
  const {toolResults}=vm.runInContext('({toolResults})',makeContext());
  const tool={name:'arw_read_batch',calls:11,bytes:84816,repeated:0,overlap:22,quoted_reads:17};
  const s={tools:[tool],quotes_available:true,cross_reads:0,incomplete_logs:0};
  const r={ranges:52,lines:2205,cross_reads:0,tools:[{...tool,quoted_reads:16}]};
  assert.match(toolResults(s).textContent,/Quote overlaps17–/);
  assert.match(toolResults({...s,returned:r}).textContent,/Quote overlaps1716/);
  assert.match(toolResults({...s,returned:r,quotes_available:false}).textContent,/Quote overlaps––/);
});

test('Calls groups input once for each axis and renders missing usage and untrusted labels safely',()=>{
  const {callBreakdown}=vm.runInContext('({callBreakdown})',makeContext());
  const {summarize}=require('../src/lib/token-attribution');
  const stats=summarize([{label:'<script>bad</script>',mode:'repair'}]);
  const section=callBreakdown({...stats,tools:[],incomplete_logs:1,cross_reads:0});
  assert.match(section.textContent,/Full repair/);
  assert.match(section.textContent,/– input/);
  assert.match(section.textContent,/<script>bad<\/script>/);
  assert.match(section.textContent,/1 incomplete logs/);
});

test('review quality is opt-in, links to both verdicts and renders untrusted text literally',()=>{
  const {reviewQuality,inFindingGroup}=vm.runInContext('({reviewQuality,inFindingGroup})',makeContext());
  const rows=['A','B'].map((id,i)=>({id,title:'<img src=x>',state:i?'stands':'disputed',unit_id:id,role:'technical',
    canonical:!i,review_visible:true,rebuttal_alert:'CONFLICTING_REBUTTALS',
    rebuttal:{reason:'<script>unsafe</script>'},rebuttal_gates:{in_repo_contract:i?'yes':'no'}}));
  const d={validation:{},findings:rows};
  assert.equal(reviewQuality(d,()=>{}),null);
  const diag=d.validation.rebuttal_calibration={mode:'shadow',proposals:[],alerts:[{cluster_id:'C1',type:'CONFLICTING_REBUTTALS',differences:['in_repo_contract'],ids:['A','B']}]};
  assert.equal(reviewQuality(d,()=>{}),null);
  diag.mode='on';
  const section=reviewQuality(d,()=>{});
  assert.match(section.textContent,/Conflicting rebuttals/);
  assert.match(section.textContent,/<script>unsafe/);
  assert.equal(elements(section).filter(x=>x.tagName==='button').length,2);
  assert.ok(!elements(section).some(x=>['script','img'].includes(x.tagName)));
  assert.ok(inFindingGroup(rows[1],'open'));
  assert.ok(inFindingGroup(rows[1],'duplicates'));
  assert.ok(inFindingGroup({...rows[1],state:'withdrawn'},'warnings'));
  assert.ok(!inFindingGroup({...rows[1],state:'withdrawn'},'open'));
});

test('repair error groups filter original rows and scope their input to the selected label',()=>{
  const {callsTable,h}=vm.runInContext('({callsTable,h})',makeContext());
  const rows=['A','A','B','A'].map((label,i)=>({label,files:['f'+i],mode:i?'repair':'full',
    usage:{input_tokens:i===2?null:i,output_tokens:1}}));
  const stats={...require('../src/lib/token-attribution').summarize(rows),tools:[],incomplete_logs:0,cross_reads:0};
  stats.calls[1].repair_after=stats.calls[2].repair_after='Quote mismatch';
  stats.calls[3].repair_after='Mixed errors';
  const root=h('div',{},callsTable(rows,'/file',stats));
  const items=elements(root);
  const button=items.find(e=>e.tagName==='button'&&e.textContent.startsWith('Quote mismatch'));
  assert.ok(button);
  assert.equal(button.textContent,'Quote mismatch (2) · 1 (1 missing) input');
  const body=items.filter(e=>e.tagName==='tbody').at(-1);
  const visible=()=>body.children.filter(e=>!e.hidden);
  button.listeners.click();
  assert.deepEqual(visible(),[body.children[1],body.children[2]]);
  const menu=items.find(e=>e.getAttribute('aria-label')==='Job label');
  menu.selectedIndex=1;
  menu.listeners.change();
  assert.deepEqual(visible(),[body.children[1]]);
  assert.equal(button.textContent,'Quote mismatch (1) · 1 input');
  items.find(e=>e.tagName==='button'&&e.textContent==='All calls (3)').listeners.click();
  assert.equal(visible().length,3);
  assert.equal(button.getAttribute('aria-pressed'),'false');
});

function inputDrilldown(receipts) {
  const context = makeContext();
  const {callsTable,h} = vm.runInContext('({callsTable,h})',context);
  const rows = receipts.map(([label,input_tokens,cached_input_tokens,mode='full'],i)=>({
    label, mode, files:['evidence'+i], attempt:i+1, usage:{input_tokens,cached_input_tokens,output_tokens:2},
  }));
  const stats = {...require('../src/lib/token-attribution').summarize(rows),tools:[],incomplete_logs:0,cross_reads:0};
  stats.assignmentFolders = [['src/a'],['src/b']];
  stats.calls.forEach((c,i)=>{ c.assignment = i%2; });
  const items = elements(h('div',{},callsTable(rows,'/file',stats)));
  const overview = items.find(e=>e.className==='cache-groups');
  assert.ok(overview, 'Calls need a summary of uncached input across labels');
  const body = items.filter(e=>e.tagName==='tbody').at(-1);
  const select = name=>items.find(e=>e.getAttribute('aria-label')===name);
  return {context, overview, body, items, select,
    buttons:elements(overview).filter(e=>e.tagName==='button'),
    visible:()=>body.children.filter(e=>!e.hidden),
  };
}

test('Uncached input groups weight all attempts, explain repairs and jump to the original rows',()=>{
  const {overview,context,body,items,select,buttons,visible}=inputDrilldown([
    ['large',1000,999],['A',100,20],['<group>',30,0],['A',20,10,'repair'],['D',30,0],['E',30,0],
  ]);
  const top=elements(overview).filter(e=>e.tagName==='li');
  assert.equal(top.length,3);
  assert.match(overview.textContent,/181 uncached/);
  assert.match(overview.textContent,/2 other labels.*31 uncached.*17[.,]13%/);
  assert.match(top[0].textContent,/A.*90 uncached.*49[.,]72%.*25[.,]00% cached.*10 .*repair/i);
  assert.match(top[1].textContent,/<group>.*30 uncached/);
  assert.match(top[2].textContent,/D.*30 uncached/);
  assert.equal(buttons[0].getAttribute('aria-label'),'View 2 calls for A');
  const folder=select('Assigned folder'), scope=select('Assignment scope');
  folder.selectedIndex=folder.children.findIndex(o=>o.textContent==='src/a/');
  scope.selectedIndex=0; folder.listeners.change();
  items.find(e=>e.textContent==='Retries (0)'&&e.tagName==='button').listeners.click();
  assert.equal(visible().length,0);
  const original=body.children[3];
  buttons[0].listeners.click();
  assert.equal(folder.selectedIndex,0);
  assert.equal(scope.disabled,true);
  assert.equal(select('Rank labels by').selectedIndex,1);
  assert.equal(select('Job label').selectedIndex,1);
  assert.deepEqual(visible(),[body.children[1],original]);
  assert.match(original.textContent,/evidence3/);
  assert.match(context.document.activeElement.textContent,/2 of 2 calls.*Uncached 90/);
  buttons[1].listeners.click();
  assert.deepEqual(visible(),[body.children[2]]);
  overview.firstElementChild=overview.children[0];
  let returned=false;
  overview.scrollIntoView=()=>{returned=true;};
  items.find(e=>e.textContent==='Back to input summary').listeners.click();
  assert.equal(context.document.activeElement,overview.firstElementChild);
  assert(returned);
  assert.deepEqual(visible(),[body.children[2]]);
});

test('Missing cache can be inspected without ranking partial data or treating it as zero',()=>{
  const {overview,body,visible,buttons,items}=inputDrilldown([
    ['A',400,0],['A',500,null],['C',3,4],['D',null,0],['E',0,0],
  ]);
  assert.doesNotMatch(overview.textContent,/%|400/);
  assert.equal(buttons[0].textContent,'View 3 calls with unknown cache');
  buttons[0].listeners.click();
  assert.deepEqual(visible(),body.children.slice(1,4));
  assert.equal(items.find(e=>e.textContent==='Cache unknown (3)').getAttribute('aria-pressed'),'true');
  items.find(e=>e.tagName==='button'&&e.textContent==='All calls (5)').listeners.click();
  assert.equal(visible().length,5);
});

test('Uncached input handles zero, unsafe totals, small shares and absent labels',()=>{
  for(const rows of [[['zero',0,0]],[['hit',4,4]]]){
    const {overview,buttons}=inputDrilldown(rows);
    assert.match(overview.textContent,/No uncached input/);
    assert.equal(buttons.length,0);
  }
  const huge= inputDrilldown([['A',Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER],['B',1,0]]);
  assert.doesNotMatch(huge.overview.textContent,/%/);
  assert.equal(huge.buttons.length,0);
  const {overview,buttons,body,visible}=inputDrilldown([[null,1000000,0],['__proto__',1,0]]);
  assert.match(overview.textContent,/No label.*>99[.,]99%.*__proto__.*<0[.,]01%/);
  buttons[0].listeners.click();
  assert.deepEqual(visible(),[body.children[0]]);
});

test('Calls rank by uncached input and summed model time without changing receipt selection',()=>{
  const {callsTable,h}=vm.runInContext('({callsTable,h})',makeContext());
  const rows=['A','B','A','C',null,'D','D'].map((label,i)=>({
    label,files:[],attempt:i+1,mode:i===2?'repair':'initial',elapsed_ms:[2,11,8,null,0,Number.MAX_SAFE_INTEGER,1][i],
    usage:{input_tokens:[20,12,10,1,0,1,1][i],output_tokens:1,cached_input_tokens:[19,1,null,2,0,1,1][i]}
  }));
  const stats={...require('../src/lib/token-attribution').summarize(rows),tools:[],incomplete_logs:0,cross_reads:0};
  const root=h('div',{},callsTable(rows,'/file',stats));
  const find=name=>elements(root).find(e=>e.getAttribute('aria-label')===name);
  const menu=find('Job label'),rank=find('Rank labels by');
  assert.ok(rank);
  const names=()=>menu.children.map(e=>e.textContent);
  const initial=names();
  menu.selectedIndex=1;
  menu.listeners.change();
  const retry=elements(root).find(e=>e.tagName==='button'&&e.textContent==='Retries (1)');
  retry.listeners.click();
  const change=i=>{rank.selectedIndex=i;rank.listeners.change();};
  change(1);
  assert.deepEqual(names(),['All labels','B · 11 uncached','A · 1 uncached (1 missing)','(No label) · 0 uncached','D · 0 uncached','C · unknown uncached']);
  assert.equal(menu.selectedIndex,2);
  change(2);
  assert.deepEqual(names(),['All labels','B · 11 ms','A · 10 ms','(No label) · 0 ms','C · unknown ms','D · unknown ms']);
  assert.equal(menu.selectedIndex,2);
  assert.equal(retry.getAttribute('aria-pressed'),'true');
  change(0);
  assert.deepEqual(names(),initial);
  assert.equal(menu.selectedIndex,1);
  menu.selectedIndex=0;
  menu.listeners.change();
  change(2);
  assert.equal(menu.selectedIndex,0);
});

test('Calls drill down by reported input across attempts without losing evidence', () => {
  const {callsTable,h}=vm.runInContext('({callsTable,h})',makeContext());
  const rows=['A','B','A','__proto__','C','B',null].map((label,i)=>({
    label,files:['file'+i],attempt:i+1,mode:i===2?'repair':'initial',validation_errors:i===2?1:0,
    usage:{input_tokens:[7,10,5,null,10,null,0][i],output_tokens:1,cached_input_tokens:0}
  }));
  const stats={...require('../src/lib/token-attribution').summarize(rows),tools:[],incomplete_logs:0,cross_reads:0};
  const root=h('div',{},callsTable(rows,'/file',stats));
  const find=name=>elements(root).find(e=>e.textContent===name&&e.tagName==='button');
  const menu=elements(root).find(e=>e.getAttribute('aria-label')==='Job label');
  assert.ok(menu);
  assert.deepEqual(menu.children.map(e=>e.textContent),[
    'All labels','A · 12 input','B · 10 input (1 missing)','C · 10 input','(No label) · 0 input','__proto__ · unknown input'
  ]);
  const body=elements(root).filter(e=>e.tagName==='tbody').at(-1);
  const original=body.children[2];
  const visible=()=>body.children.filter(e=>!e.hidden);
  const choose=i=>{menu.selectedIndex=i;menu.listeners.change();};
  choose(1);
  assert.deepEqual(visible(),[body.children[0],original]);
  find('Both (1)').listeners.click();
  assert.deepEqual(visible(),[original]);
  assert.match(original.textContent,/file2/);
  choose(2);
  assert.equal(visible().length,0);
  assert.ok(find('Both (0)'));
  find('Missing usage (1)').listeners.click();
  assert.deepEqual(visible(),[body.children[5]]);
  choose(0);
  find('All calls (7)').listeners.click();
  assert.equal(visible().length,7);
});

test('Calls filters count each receipt once and preserve files, warnings and unknown usage', () => {
  const {callsTable,h}=vm.runInContext('({callsTable,h})',makeContext());
  const rows=[{}, {validation_errors:1}, {mode:'repair',repair_reason:'syntax',ambiguous:true},
    {mode:'resume',error_class:'process'}, {turns:0}].map((r,i)=>({
    label:'Job'+i, files:['file'+i], mode:'initial', attempt:i+1,
    usage:{input_tokens:i,output_tokens:1,cached_input_tokens:i===3?null:0}, ...r
  }));
  const stats={...require('../src/lib/token-attribution').summarize(rows),tools:[],incomplete_logs:0,cross_reads:0};
  const root=h('div',{},callsTable(rows,'/file',stats));
  const controls=elements(root).filter(e=>e.getAttribute('aria-pressed')!==null);
  assert.equal(controls.length,7);
  const status=elements(root).find(e=>e.getAttribute('role')==='status');
  const body=elements(root).filter(e=>e.tagName==='tbody').at(-1);
  const original=body.children[3];
  function select(name,indices,summary) {
    const button=controls.find(e=>e.textContent===name);
    button.listeners.click();
    assert.deepEqual(controls.filter(e=>e.getAttribute('aria-pressed')==='true'),[button]);
    assert.deepEqual(body.children.filter(e=>!e.hidden).map(e=>e.children[1].textContent),indices.map(i=>'Job'+i));
    assert.match(status.textContent,summary);
  }
  assert.match(status.textContent,/Input 6 \(1 missing\)/);
  select('Both (1)',[2],/Input 2 .*Cached 0 .*Output 1/);
  assert.match(body.children[2].textContent,/Shared folder/);
  select('Either (3)',[1,2,3],/Input 6 .*Cached 0 \(1 missing\).*Output 3/);
  select('Retries (2)',[2,3],/Input 5 /);
  assert.equal(body.children[3],original);
  assert.match(original.textContent,/file3/);
  select('Rejected (2)',[1,2],/Input 3 /);
  select('Missing usage (1)',[4],/Input unknown .*Cached unknown .*Output unknown/);
  select('All calls (5)',[0,1,2,3,4],/Output 4 \(1 missing\)/);
  assert.doesNotMatch(h('div',{},callsTable(rows,'/file')).textContent,/All calls/);
  assert.match(h('div',{},callsTable(rows,'/file',{...stats,calls:[]})).textContent,/unavailable/);
});

function elements(root) {
  const out = [];
  const walk = (node) => {
    if (node instanceof Element) {
      out.push(node);
      node.children.forEach(walk);
    } else if (node.children) node.children.forEach(walk);
  };
  walk(root);
  return out;
}

const row = {
  id: 'appsmithorg__appsmith__42411',
  repo: 'appsmithorg/appsmith',
  pr: 42411,
  title: '<img src=x onerror="alert(1)">',
  status: 'EXECUTED_PASS',
  recommendation: 'no_blocking_findings',
  complete: true,
  counts: { P1: 0, P2: 0, P3: 0, P4: 0, withdrawn: 0 },
  confirmed: 0,
  usage: { calls: 8, tokens_in: 100, tokens_out: 10 },
  unverified: 4,
  cannot_determine: 1,
  gaps: 0,
  updated_at: '2026-11-04T00:00:00.000Z',
};

test('abandoned setup reads cannot replace the current form', async () => {
  for (const hash of ['#/settings', '#/settings/workspace', '#/setup', '#/onboard']) {
    const app = makeContext();
    await new Promise(resolve => setImmediate(resolve));
    const main = app.document.getElementById('main');
    main.contains = () => true;
    app.window.scrollTo = () => {};
    app.location = { hash };
    app.AbortController = AbortController;
    let reply;
    const response = new Promise(resolve => { reply = resolve; });
    app.fetch = async () => ({ok:true, json:() => response});
    vm.runInContext('state.hasRuns=true; state.sidebarRead=Promise.resolve(); state.config={repos:[]}', app);
    const render = vm.runInContext('render', app);
    const pending = render();
    await new Promise(resolve => setImmediate(resolve));
    app.location.hash = '#/jobs';
    vm.runInContext('state.navigationRead.abort()', app);
    main.replaceChildren(new Text('draft'));
    reply(hash === '#/onboard' ? [] : {demo_mode:true});
    await pending;
    assert.equal(main.textContent, 'draft', hash);
  }
});

test('ticket and onboarding submissions ignore repeat clicks and late navigation', async () => {
  for (const onboarding of [false, true]) {
    const app = makeContext();
    await new Promise(resolve => setImmediate(resolve));
    const main = app.document.getElementById('main');
    const controller = new AbortController();
    app.location = {hash:'#/jobs'};
    app.controller = controller;
    vm.runInContext('state.config={repos:[]}; state.navigationRead=controller; toast=()=>{}; refreshJobs=async()=>{}; refreshSidebar=()=>{}', app);
    const posts = [];
    app.fetch = async (_, opts) => opts.method === 'GET'
      ? {ok:true, json:async () => []}
      : new Promise(resolve => posts.push(resolve));
    if (onboarding) await app.renderOnboardStart(controller.signal);
    else app.renderNewTicket();
    const button = elements(main).find(e => e.tagName === 'button');
    const send = onboarding ? button.listeners.click : elements(main).find(e => e.tagName === 'form').listeners.submit;
    const event = {preventDefault() {}};
    const first = send(event);
    await send(event);
    assert.equal(posts.length, 1);
    assert.equal(button.disabled, true);
    posts[0]({ok:false, json:async () => ({error:'try again'})});
    await first;
    assert.equal(button.disabled, false);
    const retry = send(event);
    controller.abort();
    posts[1]({ok:true, json:async () => ({id:'local'})});
    await retry;
    assert.equal(app.location.hash, '#/jobs');
  }
});

test('inbox bounds live rows while keeping the last review reachable', () => {
  const app = makeContext();
  const rows = Array.from({length:61}, (_,i) => ({repo:'a/b',pr:i+1,id:'r'+i,complete:false}));
  const view = app.inboxGroups(rows);
  const visible = () => elements(view).filter(e => e.tagName === 'article');
  assert.equal(visible().length, 25);
  assert.match(view.textContent, /61/);
  const last = elements(view).find(e => e.tagName === 'button' && e.textContent === 'Last');
  last.listeners.click();
  assert.equal(visible().length, 11);
  assert.match(view.textContent, /a\/b#61/);
  assert.doesNotMatch(view.textContent, /a\/b#1\b/);
});

test('repository and MCP editors label every editable table field', () => {
  const app = makeContext();
  const repo = app.reposEditor({'a/b': {checkout:'demo'}});
  const mcp = app.mcpEditor(null);
  const controls = [repo, mcp].flatMap(root => elements(root)
    .filter(e => e.tagName === 'table').flatMap(table => elements(table).filter(e => e.tagName === 'input')));
  assert.equal(controls.length, 15);
  const names = controls.map(e => e.getAttribute('aria-label'));
  assert.ok(names.every(Boolean));
  assert.equal(new Set(names).size, names.length);
  assert.equal(elements(mcp).find(e => e.tagName === 'select').getAttribute('aria-label'), 'Transport');
});

test('review inbox keeps attention separate from execution and searches beyond recent PRs', () => {
  const match = vm.runInContext('reviewMatches', makeContext());
  const clean = { ...row, unverified: 0, cannot_determine: 0 };
  assert.equal(match(clean, '', 'attention'), false);
  for (const item of [row, { ...clean, recommendation: 'changes_requested' }, { ...clean, validated: false }, { ...clean, status: 'INCONCLUSIVE' }]) {
    assert.ok(match(item, '', 'attention'));
  }
  assert.ok(match({ ...clean, ticket: 'OPS-987' }, 'ops-987', 'all'));
  assert.ok(match(clean, 'Appsmith#42411', 'all'));
  assert.equal(match(clean, '', 'active'), false);
  assert.equal(match(row, '', 'unchecked'), true);
});

test('a row with unverified work warns and never gets a green badge', () => {
  const app = makeContext();
  const table = app.__prTable([row]);
  const text = table.textContent;
  assert.match(text, /4 unverified/);
  assert.match(text, /1 undecided/);
  assert.match(text, /0 coverage gaps/);
  assert.match(text, /Verification/);
  assert.equal(elements(table).filter((el) => /badge ok/.test(el.className)).length, 0, 'no green badge while verification is pending');
});

test('pending verification turns only a green badge yellow; a failed run stays red', () => {
  const app = makeContext();
  const table = app.__prTable([{ ...row, status: 'INVALIDATED', recommendation: 'changes_requested', gaps: 3 }]);
  const classes = elements(table).filter((el) => /badge/.test(el.className)).map((el) => [el.className, el.textContent]);
  assert.ok(classes.some(([cls, text]) => cls === 'badge bad' && text === 'INVALIDATED'), 'INVALIDATED keeps its red badge');
  assert.ok(classes.some(([cls, text]) => cls === 'badge bad' && text === 'Changes requested'), 'changes_requested keeps its red badge');
});

test('an unvalidated row is not shown as verified', () => {
  const app = makeContext();
  const table = app.__prTable([{ ...row, validated: false, unverified: 0, cannot_determine: 0, gaps: 0 }]);
  assert.match(table.textContent, /not validated/);
  assert.equal(elements(table).filter((el) => /badge ok/.test(el.className)).length, 0);
});

test('the inbox gives each review one next step while keeping overlapping signals', () => {
  const app = makeContext();
  const clean = { ...row, unverified: 0, cannot_determine: 0 };
  const failed = { ...clean, id: 'failed', status: 'EXECUTED_FAIL', counts: { P2: 1 }, recommendation: 'changes_requested' };
  const reviews = [row, { ...clean, id: 'clear' }, failed, { ...row, id: 'risk', counts: { P1: 2 } }];
  const grouped = app.inboxGroups(reviews);
  const articles = elements(grouped).filter(el => el.tagName === 'article');
  assert.equal(articles.length, 4);
  assert.deepEqual(articles.map(el => elements(el).find(a => a.className === 'btn').textContent),
    ['Check run', 'Inspect findings', 'Check verification', 'View summary']);
  assert.match(articles[0].textContent, /P2 × 1/);
  assert.match(articles[0].textContent, /Run failed/);
  assert.match(articles[1].textContent, /4 unverified/);
  assert.ok(app.reviewMatches(reviews[3], '', 'completed'));
  assert.ok(app.reviewMatches(reviews[3], '', 'unchecked'));
});

test('zero recorded gaps cannot turn a failed or incomplete run green', () => {
  const app = makeContext();
  for (const patch of [{ status: 'EXECUTED_FAIL' }, { complete: false }, { status: 'INCONCLUSIVE' }]) {
    const v = { ...row, unverified: 0, cannot_determine: 0, ...patch };
    for (const view of [app.__prTable([v]), app.__prSummary({ validation: v })]) {
      assert.doesNotMatch(view.textContent, /\bverified\b/);
      assert.equal(elements(view).filter(el => /badge ok/.test(el.className)).length, 0);
    }
  }
});

test('zero coverage gaps can coexist with limited evidence on a finding', () => {
  const app = makeContext();
  const v = { ...row, unverified: 0, cannot_determine: 0, evidence_limitations: 1 };
  const d = { validation: { ...v, evidence_gaps: [{ id: 'F1', limitations: ['Missing graph edge <img>'] }] } };
  assert.ok(app.reviewMatches(v, '', 'attention'));
  assert.equal(app.reviewMatches(v, '', 'unchecked'), false);
  const summary = app.__prSummary(d);
  for (const view of [app.__prTable([v]), summary]) {
    assert.match(view.textContent, /0 coverage gaps/);
    assert.match(view.textContent, /1 finding with limited evidence/);
    assert.doesNotMatch(view.textContent, /No recorded gaps|Open verification/);
  }
  assert.match(summary.textContent, /Missing graph edge <img>/);
  assert.equal(elements(summary).some(el => el.tagName === 'img'), false);
});

test('failed batch summaries distinguish recorded unit job outcomes only for a matching closed review', () => {
  const app = makeContext();
  const d = { validation: { ...row, status: 'EXECUTED_FAIL', complete: false, context_id: 'ctx' } };
  const progress = { context_id:'ctx', phases:{batch:{status:'EXECUTED_FAIL'}}, steps:[{state:'failed',label:'Validate'}],
    units:['EXECUTED_PASS','INCONCLUSIVE','EXECUTED_FAIL'].map(status => ({status})), total_units:3 };
  const show = (p, data=d) => app.__prSummary(data, null, {...progress,...p}).textContent;
  assert.match(show({}), /Unit jobs · 1 failed · 1 inconclusive · 1 passed/);
  assert.match(show({units:[{status:'EXECUTED_PASS'}],total_units:1}), /Unit jobs · 1 passed/);
  for (const change of [{context_id:'old'}, {total_units:4}, {phases:{batch:{status:'RUNNING'}}},
    {units:[{status:'UNKNOWN'}],total_units:1}, {units:[],total_units:0}]) assert.doesNotMatch(show(change), /Unit jobs/);
  for (const change of [{drift:['changed']},{status:'EXECUTED_PASS'},{context_id:null}])
    assert.doesNotMatch(show({}, {validation:{...d.validation,...change}}), /Unit jobs/);
});

test('the decision panel never attributes another revision’s failed step to this review', () => {
  const app = makeContext();
  const validation = { ...row, context_id: 'current', status: 'EXECUTED_FAIL', complete: false };
  const progress = { context_id: 'other', steps: [{ state: 'failed', label: 'Validate' }] };
  const show = (v, p) => app.__prSummary({ validation: v }, null, p).textContent;
  assert.doesNotMatch(show(validation, progress), /First failed step/);
  assert.match(show(validation, progress), /Refresh.*before deciding/);
  assert.match(show(validation, { ...progress, context_id: 'current' }), /First failed step · Validate/);
  assert.match(show({ ...validation, drift: ['changed'] }, progress), /reviewed inputs changed/);
  assert.match(show(validation, null), /Check Diagnostics/);
  assert.doesNotMatch(show({ ...row, context_id: 'current', complete: true }, progress), /First failed step|Refresh/);
});

test('the decision panel points to the first recorded failure, without guessing from warnings', () => {
  const app = makeContext();
  const d = { validation: { ...row, status: 'EXECUTED_FAIL', complete: false } };
  const steps = [{ label: 'Ticket', state: 'warn' }, { label: 'Validate <tag>', state: 'failed' }, { label: 'Publish', state: 'failed' }];
  const view = app.__prSummary(d, null, { steps });
  assert.match(view.textContent, /First failed step · Validate <tag>/);
  assert.doesNotMatch(view.textContent, /Ticket|Publish/);
  assert.equal(elements(view).filter(el => el.tagName === 'tag').length, 0);
  assert.match(app.__prSummary(d, null, { steps: steps.slice(0, 1) }).textContent, /Check Diagnostics/);
  assert.doesNotMatch(app.__prSummary({ validation: row }, null, { steps }).textContent, /First failed step/);
});

test('a jump to a long finding opens and focuses its heading at the start', () => {
  const app = makeContext();
  const card = new Element('details');
  const heading = new Element('summary');
  let focused, position;
  heading.focus = options => { focused = options.preventScroll; };
  card.firstElementChild = heading;
  card.scrollIntoView = options => { position = options.block; };
  app.revealFinding(card);
  assert.equal(card.open, true);
  assert.equal(focused, true);
  assert.equal(position, 'start');
});

test('range subjects stay readable and the original full revision stays searchable', () => {
  const app = makeContext();
  const range = {subject:evil,head:'b'.repeat(12),base:'a'.repeat(12)};
  const local = {...row, title:evil+' ('+range.head+' vs '+'a'.repeat(40)+')', range};
  const view = app.__prTable([local]);
  assert.ok(view.textContent.includes(evil));
  assert.ok(!view.textContent.includes('a'.repeat(40)));
  assert.ok(view.textContent.includes(range.head) && view.textContent.includes(range.base));
  assert.equal(elements(view).some(el=>el.tagName==='img'),false);
  assert.ok(vm.runInContext('reviewMatches',app)(local,'a'.repeat(40),'all'));
});
test('h() renders model text as text, not markup', () => {
  const app = makeContext();
  const table = app.__prTable([row]);
  assert.match(table.textContent, /<img src=x onerror="alert\(1\)">/);
  assert.equal(elements(table).filter((el) => el.tagName === 'img').length, 0);
});

test('coverage navigation exposes all three sources, including runs without items', () => {
  const app = makeContext();
  const view = vm.runInContext('verificationView', app);
  const d = { validation: { gaps: [evil], counts: {}, status: 'EXECUTED_FAIL' },
    verification: { gaps: 1, cannot_determine: 0, unverified: 1 },
    overview: { unverified: ['unexamined branch'] } };
  let route;
  const summary = app.__prSummary(d, (...args) => { route = args; });
  elements(summary).find(el => el.tagName === 'button' && el.textContent.includes('Open verification')).listeners.click();
  assert.deepEqual(route, ['Spec & Coverage', 'Verification']);
  const root = view(d);
  assert.match(root.textContent, /unexamined branch/);
  assert.ok(root.textContent.includes(evil));
  assert.ok(!elements(root).some(el => el.tagName === 'img'));
  d.items = [{ id: 'I1', result: 'cannot_determine', text: 'Missing proof' }, { id: 'I2', result: 'pass' }];
  d.verification.cannot_determine = 1;
  const all = view(d);
  assert.match(all.textContent, /Missing proof/);
  assert.doesNotMatch(all.textContent, /I2/);
  d.overview = null;
  assert.match(view(d).textContent, /unavailable/i);
});

test('zero findings still points to unverified work even with zero coverage gaps', () => {
  const app = makeContext();
  const d = {id:'r', validation:{complete:true, status:'EXECUTED_PASS', recommendation:'no_blocking_findings', counts:{}},
    findings:[], verification:{gaps:0, unverified:1, cannot_determine:0}, overview:{unverified:['Compare the two answers']}};
  let route;
  const go = (...args) => { route = args; };
  const summary = app.__prSummary(d, go);
  assert.match(summary.textContent, /Check unverified work/);
  assert.doesNotMatch(summary.textContent, /Review the gaps|Inspect coverage/);
  assert.match(summary.textContent, /0 coverage gaps/);
  const empty = app.h('div', {}, app.__findingsView(d, {}, go));
  assert.match(empty.textContent, /No findings reported/);
  assert.doesNotMatch(empty.textContent, /filter|severity|approved/i);
  assert.match(empty.textContent, /Check unverified work/);
  const button = elements(empty).find(el => el.tagName === 'button' && el.textContent === 'Open verification');
  button.listeners.click();
  assert.deepEqual(route, ['Spec & Coverage','Verification']);
  assert.equal(vm.runInContext('state.jumpVerification', app), d.id);
  for (const [counts, hint] of [
    [{cannot_determine:2}, 'Check undecided requirements'],
    [{gaps:1}, 'Check coverage gaps'],
    [{gaps:1, unverified:1, cannot_determine:1}, 'Check coverage gaps, undecided requirements and unverified work'],
  ]) assert.ok(app.__prSummary({...d, verification:counts}, go).textContent.includes(hint));
  const draw = x => app.h('div', {}, app.__findingsView({...d, ...x}, {}, go)).textContent;
  assert.match(draw({overview:null, verification:{}}), /Synthesis unavailable/);
  assert.match(draw({validation:{...d.validation, complete:false}}), /incomplete/i);
  assert.match(draw({validation:{...d.validation, status:'EXECUTED_FAIL'}}), /incomplete/i);
  assert.match(draw({validation:{...d.validation, drift:['changed']}}), /inputs changed/);
  assert.match(draw({reviewer:{status:'partial'}}), /incomplete/i);
});

test('filtered findings can restore withdrawn and duplicate entries in one action', () => {
  const app = makeContext();
  app.location = {hash:'#/pr/sample'};
  let draws = 0;
  app.render = () => { draws++; };
  const f = vm.runInContext('state.filters', app);
  f.sev.clear();
  f.tier.clear();
  f.bucket = 'blocking';
  const view = app.h('div', {}, app.__findingsView({findings:[
    {id:'one', severity:'P2', state:'withdrawn'}, {id:'two', severity:'P4', canonical:false},
  ]}, {}));
  assert.doesNotMatch(view.textContent, /No findings reported/);
  const reset = elements(view).find(el => el.tagName === 'button' && el.textContent === 'Show all 2 findings');
  assert.ok(reset);
  assert.equal(f.group, 'open');
  assert.equal(f.sev.size, 0);
  reset.listeners.click();
  assert.equal(draws, 1);
  assert.equal(f.group, 'all');
  assert.equal(f.bucket, 'all');
  assert.deepEqual([...f.sev].sort(), ['P1','P2','P3','P4']);
  for (const tier of ['CORROBORATED','DISPUTED','SINGLE_PASS','UNPROVEN']) assert.ok(f.tier.has(tier));
  // Withdrawn findings are controlled by Status, independently of confidence.
  f.tier.delete('DISPUTED');
  const narrowed = app.h('div', {}, app.__findingsView({findings:[
    {id:'other', severity:'P3', state:'disputed'},
  ]}, {}));
  assert.match(narrowed.textContent, /filters active/);
});

test('verification links use unique structured answers and leave source counts unchanged', () => {
  const app = makeContext();
  const item = {id:'I2', result:'pass', text:evil, verdicts:[
    {role:'business', unit_id:'B1', verdict:'pass', note:'Expected'},
    {role:'technical', unit_id:'B1', verdict:'cannot_determine', note:'Missing evidence'}]};
  const d = {id:'r', validation:{gaps:[],context_id:'c',context_digest:'d'}, gate:{version:'one'},
    verification:{gaps:0, unverified:1, cannot_determine:1}, overview:{unverified:['Text mentions I3 and I9']},
    items:[item, {id:'I3', result:'pass'}, {id:'I4', result:'cannot_determine', text:evil}]};
  const clicked = [];
  const view = app.verificationView(d, key => clicked.push(key));
  const jump = root => elements(root).filter(el => el.tagName === 'button' && /^(Compare|Open) I\d+$/.test(el.textContent));
  assert.match(view.textContent, /2 of 2 records/);
  assert.match(view.textContent, /Text mentions I3 and I9/);
  assert.equal(elements(view).some(el => el.tagName === 'img'), false);
  for(const button of jump(view)) button.listeners.click();
  assert.deepEqual(clicked.sort(), ['I2','I4']);
  const duplicate = {...d, items:[...d.items, item]};
  assert.equal(app.reviewItemKey(duplicate,'I2'), null);
  assert.equal(jump(app.verificationView(duplicate, () => {})).length, 1);
  assert.equal(jump(app.verificationView({...d, validation:{gaps:[]}}, () => {})).length, 0);
  assert.equal(jump(app.verificationView({...d, items:[{...item,verdicts:[]}]}, () => {})).length, 0);
  assert.equal(item.result, 'pass');
});

test('only findings listed by the brief carry its blocker label', () => {
  const group = vm.runInContext('findingGroup', makeContext());
  const ids = new Set(['a']);
  assert.equal(group({ id: 'a', ui_bucket: 'blocking' }, ids), 'blocking');
  assert.equal(group({ id: 'b', ui_bucket: 'blocking', severity: 'P3' }, ids), 'other');
  assert.equal(group({ id: 'c', ui_bucket: 'needs_verification' }, ids), 'needs_verification');
  assert.equal(group({ id: 'd', ui_bucket: 'blocking' }, null), 'other');
});

test('Cost compares observed totals locally only for matching completed scope and distinct receipts', () => {
  const app = makeContext();
  const hash = 'a'.repeat(64), other = 'b'.repeat(64);
  const now = {snapshotVersion:1, prKey:hash, receipts:hash, inputs:hash, execution:hash, tool:hash,
    plan:hash, patch:hash, base:hash.slice(0,40), head:other.slice(0,40), model:'luna', effort:'low',
    status:'EXECUTED_PASS', reviewComplete:true, gaps:0, missingCalls:0, totalTokens:120,
    reportedTokens:120, reportedInput:100, reportedOutput:20, cachedInput:null, calls:2,
    repairCalls:1, planningCalls:0, repairTokens:20};
  const old = {...now, receipts:other, tool:other, totalTokens:100, reportedTokens:100, reportedInput:80};
  const view = app.costComparison(now);
  const box = elements(view).find(e => e.tagName === 'textarea');
  const compare = raw => {
    box.value = raw;
    box.listeners.input();
    assert.doesNotMatch(view.textContent, /Observed change/);
    elements(view).find(e => e.tagName === 'button').listeners.click();
    return view.textContent;
  };
  for (const raw of ['', 'null', '[]', '{}', ' '.repeat(17000)+JSON.stringify(old),
    ...[now, ...[{snapshotVersion:undefined}, {inputs:other}, {execution:other}, {head:now.base},
      {prKey:other}, {model:'other'}, {effort:''}, {plan:other}, {patch:other}, {base:now.head},
      {gaps:1}, {status:'FAILED'}, {reviewComplete:false}, {missingCalls:1}, {totalTokens:null}, {totalTokens:{toString:1}},
      {repairTokens:101}, {cachedInput:90}, {calls:-1}, {planningCalls:3}, {reportedInput:81},
      {reportedOutput:2**54}].map(x => ({...old,...x}))].map(x => JSON.stringify(x))]) {
    assert.doesNotMatch(compare(raw), /Observed change/);
  }
  const result = compare(JSON.stringify(old));
  assert.match(result, /Observed change.*\+20 tokens/);
  assert.match(result, /Runtime digest changed/);
  assert.match(result, /Repair tokens/);
  assert.match(result, /Input \+20.*Output 0.*Cache split unavailable/);
  now.cachedInput = 60;
  const cached = { ...old, cachedInput: 10, reportedInput: 70, reportedOutput: 30 };
  assert.match(compare(JSON.stringify(cached)), /Uncached input -20.*Cached input \+50.*Output -10/);
  assert.match(compare(JSON.stringify({ ...cached, cachedInput: 0 })), /Uncached input -30.*Cached input \+60.*Output -10/);
  assert.match(compare(JSON.stringify({ ...cached, reportedTokens: 120, totalTokens: 120, reportedOutput: 50 })),
    /Uncached input -20.*Cached input \+50.*Output -30/);
  for (const change of [{ head: now.base }, { cachedInput: 71 }, { gaps: 1 }, { missingCalls: 1 }]) {
    const warning = compare(JSON.stringify({ ...cached, ...change }));
    assert.match(warning, /No delta/);
    assert.doesNotMatch(warning, /Uncached input|Change by token type/);
  }
  assert.match(compare(JSON.stringify({...old, totalTokens:130, reportedTokens:130, reportedInput:110})), /-10 tokens/);
});

test('PR size sends bodyless GET requests from both single and batch buttons', async () => {
  const app = makeContext();
  await new Promise(resolve=>setImmediate(resolve));
  app.AbortController = AbortController;
  const sent = [];
  app.fetch = async (url, options) => {
    sent.push([url,options.method,options.body]);
    const number = Number(new URL(url,'http://localhost').searchParams.get('pr'));
    return {ok:true,json:async()=>({number,repo:'a/b',state:'OPEN',headRefOid:'c'.repeat(40),
      changedFiles:1,additions:1,deletions:0,large:false,limits:{files:10,lines:10}})};
  };
  const preview = app.prSizePreview();
  for (const ids of [[12],[12,13]]) {
    preview.select('a/b',ids);
    await elements(preview.panel).find(n=>n.tagName==='button').listeners.click();
    assert.match(preview.panel.textContent,/a\/b#12/);
  }
  assert.deepEqual(sent,[12,12,13].map(n=>['/api/github/pr-size?repo=a%2Fb&pr='+n,'GET',undefined]));
});

test('PR size targets match the selected standard batch without coercing invalid IDs', () => {
  const app = makeContext();
  const ids = (raw,opts={}) => [...app.prSizeTargets(raw,opts)];
  const twenty = Array.from({length:20},(_,i)=>i+1);
  assert.deepEqual(ids('15, 12 15'),[15,12]);
  assert.deepEqual(ids(twenty.join(',')),twenty);
  for (const bad of ['', '0,2','01,3','1e2,3','1.2', '2,-3', '1,9007199254740992', [...twenty,21].join(',')])
    assert.deepEqual(ids(bad),[]);
  for (const opts of [{demo:true},{local:true},{reviewer:true}]) assert.deepEqual(ids('1,2',opts),[]);
  assert.deepEqual(ids('12',{reviewer:true}),[12]);
});

test('batch PR size distinguishes incomplete totals and retries only missing rows in selection order', async () => {
  const app = makeContext();
  const numbers = [7,4,9], repo = 'sample/repo', rows = new Map(), log = [];
  const controller = new AbortController();
  const data = number => ({repo,number,state:'OPEN',headRefOid:'a'.repeat(40),changedFiles:number,
    additions:2,deletions:3,large:number>8,limits:{files:8,lines:50}});
  const fetchRow = async n => {
    log.push(n);
    if (n===4) throw Error('<failed>');
    return {...data(n),previous:{id:'other__repo__7',input:88}};
  };
  const view = () => app.prSizeSummary(numbers,rows);
  assert.doesNotMatch(view(),/0 files/);
  await app.loadPrSizes(repo,numbers,rows,controller.signal,fetchRow,()=>{});
  assert.deepEqual(log,numbers);
  assert.equal(rows.get(7).previous,undefined);
  assert.equal(rows.get(4).error,'<failed>');
  assert.match(view(),/2 of 3.*1 large.*16 files.*10 changed lines/);
  await app.loadPrSizes(repo,numbers,rows,controller.signal,async n=>{log.push(n);return data(n);},()=>{});
  assert.deepEqual(log,[7,4,9,4]);
  assert.match(view(),/3 of 3.*20 files.*15 changed lines/);
  rows.clear();
  await app.loadPrSizes(repo,numbers,rows,controller.signal,async n=>{
    if (n===4) controller.abort();
    return data(n+1);
  },()=>{});
  assert.deepEqual([...rows.keys()],[7]);
  assert.ok(rows.get(7).error);
  const max = Number.MAX_SAFE_INTEGER;
  rows.set(4,{...data(4),changedFiles:max,large:true});
  rows.set(9,data(9));
  assert.match(view(),/2 of 3.*Totals unavailable/);
  const pending = new Map();
  await app.loadPrSizes(repo,[7,4],pending,new AbortController().signal,
    async n=>n===7 ? {...data(n),repo:'other/repo'} : {...data(n),large:true},()=>{});
  assert.ok(pending.get(7).error && pending.get(4).error);
});

test('PR size history compares full heads and separates a previous review from a rerun estimate', () => {
  const app = makeContext();
  const head = 'a'.repeat(40);
  const previous = {id:'sample__meter__1',head,input:88,cached:66,complete:true,calls:2,unattributed:1};
  const panel = app.savedPrCostPanel(previous,head);
  assert.match(panel.textContent,/Saved standard review.*Same head.*Base and settings not compared/);
  assert.match(panel.textContent,/88 input.*75[.,]00% cached.*22 uncached.*2 calls.*1 call without a model name/);
  const link = elements(panel).find(n => n.tagName === 'a');
  assert.equal(link.getAttribute('href'),'#/pr/sample__meter__1');
  assert.equal(link.getAttribute('target'),'_blank');
  assert.equal(link.getAttribute('rel'),'noopener');
  const changed = app.savedPrCostPanel({...previous,complete:false,cached:null},'a'.repeat(39)+'b');
  assert.match(changed.textContent,/Different head.*incomplete.*cache unknown/i);
  assert.doesNotMatch(changed.textContent,/Same head|% cached|0 uncached/);
  assert.doesNotMatch(app.savedPrCostPanel({...previous,input:0,cached:0},head).textContent,/NaN|% cached/);
  assert.equal(app.savedPrCostPanel(undefined,head),null);
});

test('PR actions can inspect a matching cost snapshot before refresh without starting a job', async () => {
  const app = makeContext();
  const d = {id:'org__repo__1', identity:{repo:'org/repo', pr:1}, validation:{context_id:'abc'}, gate:{version:'v1'}};
  const snapshot = {context:'abc', base:'a', head:'b', patch:'p', plan:'q', tool:'t', model:'m', effort:'low',
    totalTokens:0, calls:0, reviewComplete:true, gaps:0, status:'EXECUTED_PASS'};
  const requests = [];
  let response = {...d, costSnapshot:snapshot};
  app.api = async (...args) => { requests.push(args); return response; };
  const panel = app.prActions(d);
  const button = (root, label) => elements(root).find(x => x.tagName === 'button' && x.textContent === label);
  const preview = button(panel, 'Cost before re-run');
  assert.ok(preview);
  assert.equal(requests.length, 0);
  await preview.listeners.click();
  assert.deepEqual(requests, [['GET','/api/prs/org__repo__1?view=cost']]);
  assert.match(panel.textContent, /0 tokens/);
  let copied;
  app.copyText = text => { copied = JSON.parse(text); };
  await button(panel, 'Copy cost snapshot').listeners.click();
  assert.deepEqual(copied, snapshot);
  for (const mismatch of [{id:'other'}, {gate:{version:'v2'}}, {costSnapshot:{...snapshot, context:'xyz'}}]) {
    response = {...d, costSnapshot:snapshot, ...mismatch};
    await preview.listeners.click();
    assert.match(panel.textContent, /Reload/);
    assert.ok(!button(panel, 'Copy cost snapshot'));
  }
  response = {...d, costSnapshot:{...snapshot, totalTokens:null, effort:null, gaps:1}};
  await preview.listeners.click();
  assert.match(panel.textContent, /Total unknown/);
  assert.match(panel.textContent, /effort/);
  assert.match(panel.textContent, /incomplete/i);
  assert.doesNotMatch(panel.textContent, /0 tokens/);
  for (const extra of [{legacyUnbound:true}, {reviewer:{}}, {identity:{...d.identity,local:{}}}, {gate:{}}]) {
    assert.ok(!button(app.prActions({...d,...extra}), 'Cost before re-run'));
  }
});


test('investigation requests preserve the recommendation and render model text literally', () => {
  const app = makeContext();
  const validation = {status:'EXECUTED_PASS',complete:true,counts:{},recommendation:'no_blocking_findings',gaps:[],warnings:[]};
  const show = investigations => app.__prSummary({validation,investigations});
  const panel = show([{unit_id:'V0',role:'technical',summary:'Inspect <img> input'}]);
  assert.match(panel.textContent,/No blocking findings/);
  assert.match(panel.textContent,/V0 · technical/);
  assert.match(panel.textContent,/Inspect <img> input/);
  assert.equal(elements(panel).some(el => el.tagName === 'IMG'),false);
  assert.doesNotMatch(show([]).textContent,/Investigation request/);
  assert.match(show(null).textContent,/Investigation notes unavailable/);
});

test('prSummary separates execution complete from verification pending', () => {
  const app = makeContext();
  const summary = app.__prSummary({
    verification: { unverified: 4, cannot_determine: 1, gaps: 0 },
    validation: {
      status: 'EXECUTED_PASS', recommendation: 'no_blocking_findings', complete: true,
      counts: { P1: 0, P2: 0, P3: 0, P4: 0, withdrawn: 0 },
      gaps: [], warnings: [], drift: [], size: null, opt_outs: [], carried_over: null,
      context_id: '0123456789abcdef', validated_at: '2026-11-04T00:00:00.000Z',
    },
  });
  assert.match(summary.textContent, /execution complete/);
  assert.match(summary.textContent, /4 unverified/);
  assert.match(summary.textContent, /1 undecided/);
  assert.equal(elements(summary).filter((el) => /badge ok/.test(el.className)).length, 0, 'no green badge while verification is pending');

  const incomplete = app.__prSummary({
    verification: { unverified: 1, cannot_determine: 0, gaps: 0 },
    validation: {
      status: 'EXECUTED_PASS', recommendation: 'changes_requested', complete: false,
      counts: { P1: 0, P2: 1, P3: 0, P4: 0, withdrawn: 0 },
      gaps: [], warnings: [], drift: [], size: null, opt_outs: [], carried_over: null,
      context_id: '0123456789abcdef', validated_at: '2026-11-04T00:00:00.000Z',
    },
  });
  assert.match(incomplete.textContent, /incomplete/);
  assert.doesNotMatch(incomplete.textContent, /execution complete/);
});

// ---- the onboarding wizard ----
const evil = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
const session = (over = {}) => ({ id: 'abcd', target: 'D:/src/' + evil, name: null, options: { dryRun: true }, status: 'waiting_input', stage: 'verify', logs: [{ at: 'x', text: 'recon ' + evil }], pending: null, preview: null, result: null, error: null, ...over });
const noActions = { answer() {}, cancel() {}, again() {} };
const buttonsOf = (root) => elements(root).filter((el) => el.tagName === 'button').map((el) => el.textContent);

test('the wizard shows repository, model and engine text as text, never as markup', () => {
  const app = makeContext();
  const view = app.__onboardView(session({
    error: evil,
    pending: { seq: 1, kind: 'ask', id: 'verify-q:profile', text: 'Which profile? ' + evil, default_value: evil },
    preview: '=== Onboarding preview ===\n' + evil,
    result: { status: 'DECLINED', name: 'acme/' + evil, verification: { status: 'SKIPPED', reason: evil }, upstream: [{ name: evil, verification: { status: 'VERIFIED' } }], patch: { checkout: evil }, profile_md: '# ' + evil, checklist_md: evil, runDir: evil },
  }), noActions);
  assert.equal(elements(view).filter((el) => ['img', 'script', 'iframe'].includes(el.tagName)).length, 0, 'no element came out of untrusted text');
  assert.ok(view.textContent.includes(evil), 'the text itself is shown');
  assert.equal(elements(view).filter((el) => el.tagName === 'input').some((el) => el.attributes.value === evil), true, 'the default answer is a value, not markup');
});

test('the wizard offers Run, Edit, Skip and Quit for a host command, and Approve or Decline at the gate', () => {
  const app = makeContext();
  const command = app.__onboardView(session({ pending: { seq: 2, kind: 'ask', id: 'run-confirm', text: 'Run on this host, in the repository folder:\n  mvn -B test\n[Y] run / [e] edit / [s] skip / [q] quit', default_value: 'y' } }), noActions);
  assert.deepEqual(buttonsOf(command).filter((b) => b !== 'Cancel'), ['Run', 'Edit', 'Skip verification', 'Quit']);
  assert.match(command.textContent, /mvn -B test/);
  const gate = app.__onboardView(session({ stage: 'gate', pending: { seq: 3, kind: 'confirm', id: 'approve-write', text: 'Approve & write?', default_value: false }, preview: '--- profile.md ---' }), noActions);
  assert.deepEqual(buttonsOf(gate).filter((b) => b !== 'Cancel'), ['Approve and write', 'Decline']);
  assert.match(gate.textContent, /Nothing has been written yet/);
  const finished = app.__onboardView(session({ status: 'done', stage: 'done', result: { status: 'WRITTEN', name: 'acme/x', verification: { status: 'VERIFIED', test_command: 'mvn -B test' } } }), noActions);
  assert.ok(buttonsOf(finished).includes('Onboard another') && !buttonsOf(finished).includes('Cancel'));
  assert.match(finished.textContent, /written to config/);
  assert.match(finished.textContent, /arw project check acme\/x/);
});

test('a stopped, declined or failed session never shows a finished step', () => {
  const app = makeContext();
  for (const status of ['aborted', 'declined', 'error']) {
    const view = app.__onboardView(session({ status, stage: 'done', error: status === 'error' ? 'boom' : null }), noActions);
    assert.equal(elements(view).filter((el) => /\bdone\b/.test(el.className)).length, 0, status);
  }
});

test('action-first briefView leads with Verdict & blocking findings and escapes untrusted text', () => {
  const app = makeContext();
  const nodes = app.__briefView({
    title: evil,
    intent: { text: 'derived ' + evil, confirmed: false },
    purpose: [],
    parts: [],
    behaviour: { rows: [], passed: [], tally: {}, base_recorded: false },
    affected: { counts: {}, attention: [], outside: 'none', index_gap: null },
    decisions: [{ source: 'REVIEW', text: 'Record gate' }],
    verdict: {
      recommendation: 'block_until_fixed',
      complete: true,
      blocking: [{
        source: 'B1-business-F1',
        severity: 'P1',
        votes: 2,
        corroborated: true,
        text: 'XSS check ' + evil,
        where: 'src/app.py:10',
        path: 'src/app.py',
        start_line: 10,
        end_line: 12,
        against: 'CK-SEC-1',
      }],
      others: { P3: 1, P4: 0, suggestions: 0 },
      unchecked: [],
      undecided: [],
    },
    reading: [],
  }, { id: 'acme__app__1' }, () => {});
  const root = new Element('div');
  root.append(...nodes);
  const headings = elements(root).filter((el) => el.tagName === 'h2').map((el) => el.textContent);
  assert.equal(headings[0], 'Verdict & blocking findings');
  assert.equal(headings[1], 'Needs your decision & gaps');
  assert.equal(elements(root).filter((el) => ['img', 'script', 'iframe'].includes(el.tagName)).length, 0);
  assert.match(root.textContent, /P1/);
  assert.match(root.textContent, /corroborated · 2 votes/);
  assert.ok(root.textContent.includes(evil));
});

test('resolvePrView maps legacy 13 tab names into 4 primary views and sub-tabs', () => {
  const app = makeContext();
  assert.deepEqual([...app.__resolvePrView('Brief')], ['Brief & Decide', null]);
  assert.deepEqual([...app.__resolvePrView('Findings')], ['Findings', null]);
  assert.deepEqual([...app.__resolvePrView('Verification')], ['Spec & Coverage', 'Verification']);
  assert.deepEqual([...app.__resolvePrView('Viewpoints')], ['Spec & Coverage', 'Viewpoints']);
  assert.deepEqual([...app.__resolvePrView('Impact')], ['Spec & Coverage', 'Impact']);
  assert.deepEqual([...app.__resolvePrView('Calls')], ['Diagnostics', 'Calls']);
  assert.deepEqual([...app.__resolvePrView('Logs')], ['Diagnostics', 'Logs']);
  assert.deepEqual([...app.__resolvePrView('Flows')], ['Spec & Coverage', 'Flows']);
});

test('Action Hub DOM views (Flows, Advisor, Tier Filters, Copy Fix Prompt, Reject Kind, Handoff, Knowledge) render pure text with zero XSS injection', () => {
  const app = makeContext();

  // 1. flowsView
  const flowRoot = new Element('div');
  flowRoot.append(...app.__flowsView({
    flow_graph: {
      fanout_mode: 'full',
      entrypoints: 1,
      global_guards: [{ framework: 'spring', kind: 'auth', path: 'src/Sec.java', line: 8, route_prefix: '/api/**', permit_all: false, detail: evil }],
      flows: [{
        id: 'FLOW-1',
        entrypoint: { kind: 'HTTP', label: 'HTTP POST /api/checkout ' + evil, path: 'src/Ctrl.java', symbol: 'Ctrl.checkout', line: 12, tags: ['tx'] },
        chain: [
          { path: 'src/Ctrl.java', symbol: 'Ctrl.checkout', line: 12, changed: false, tags: ['tx'], via: 'ast' },
          { path: 'src/Svc.java', symbol: 'Svc.pay', line: 30, changed: true, tags: [], via: 'di-interface' },
        ],
        sinks: [{ kind: 'External-HTTP', symbol: 'restTemplate.post ' + evil, path: 'src/Client.java', line: 44, in_tx: true, depth: 2 }],
        global_guards: [{ framework: 'spring', kind: 'auth', path: 'src/Sec.java', line: 8, route_prefix: '/api/**', permit_all: false, detail: evil }],
        downstream_repos: [{ repo: 'acme/worker', caller_symbol: 'Worker.run', target_symbol: 'Ctrl.checkout' }],
        async_consumers: [],
        siblings: [],
        entity_siblings: [],
        delta: ['sink added: External-HTTP'],
      }],
      witness_flows: [],
    },
  }));
  assert.equal(elements(flowRoot).filter((el) => ['img', 'script', 'iframe'].includes(el.tagName)).length, 0);
  assert.match(flowRoot.textContent, /Ctrl\.checkout/);
  assert.match(flowRoot.textContent, /di-interface/);
  assert.match(flowRoot.textContent, /in-tx/);
  assert.match(flowRoot.textContent, /acme\/worker/);
  assert.ok(flowRoot.textContent.includes(evil));

  // 2. findingsView + trust_tier badges + rejection_kind select + buildFixPrompt
  const sampleMeta = {
    id: 'B1-technical-F1',
    severity: 'P1',
    state: 'stands',
    votes: 2,
    corroborated: true,
    trust_tier: 'CORROBORATED',
    detail: {
      id: 'B1-technical-F1',
      title: 'Missing auth ' + evil,
      asis: 'Unauthenticated route',
      tobe: 'Require auth ' + evil,
      impact: 'Privilege escalation',
      confidence: 'CONFIRMED',
      authority: { kind: 'inferred', id: 'engineering-judgement' },
      trigger: { given: 'anon', when: 'POST /admin', then: '200 OK' },
      fix: { kind: 'code_change', asis: 'old()', tobe: 'new()', reason: 'add @PreAuthorize' },
      evidence: [{ kind: 'code', path: 'src/Ctrl.java', start_line: 12, end_line: 12, quote: 'old()' }],
    },
  };
  const prObj = { id: 'acme__app__1', identity: { repo: 'acme/app', pr: 1 }, findings: [sampleMeta], feedback: null,
    overview: { flows: [{ flow: 'linked flow', finding_ids: [sampleMeta.id] }, { flow: 'unrelated flow', finding_ids: [] }] } };
  const findRoot = new Element('div');
  findRoot.append(...app.__findingsView(prObj));
  const search = elements(findRoot).find(el => el.attributes['aria-label'] === 'Search findings');
  const card = elements(findRoot).find(el => el.attributes['data-finding-id'] === sampleMeta.id);
  assert.match(card.textContent, /linked flow/);
  assert.doesNotMatch(card.textContent, /unrelated flow/);
  assert.ok(card.textContent.indexOf('Privilege escalation') < card.textContent.indexOf('src/Ctrl.java'));
  assert.ok(card.textContent.indexOf('src/Ctrl.java') < card.textContent.indexOf('Expected behavior'));
  assert.ok(card.textContent.indexOf('Evidence') < card.textContent.indexOf('Suggested fix'));
  assert.equal(card.open, true);
  search.value = 'no-such-path';
  search.listeners.input();
  assert.equal(card.hidden, true);
  search.value = 'ctrl.java';
  search.listeners.input();
  assert.equal(card.hidden, false);
  assert.equal(elements(findRoot).filter((el) => ['img', 'script', 'iframe'].includes(el.tagName)).length, 0);
  assert.match(findRoot.textContent, /CORROBORATED/);
  assert.match(findRoot.textContent, /Copy Fix Prompt/);
  const optVals = elements(findRoot).filter((el) => el.tagName === 'option').map((el) => el.attributes.value);
  assert.ok(['false_positive', 'wontfix_style', 'out_of_scope', 'duplicate'].every((k) => optVals.includes(k)), `missing REJECTION_KINDS options in ${optVals}`);

  const fixPrompt = app.__buildFixPrompt(prObj, sampleMeta);
  const src = sampleMeta.detail.evidence[0];
  const mixed = app.__buildFixPrompt(prObj, { ...sampleMeta, detail: { ...sampleMeta.detail, evidence: [
    src, { ...src, revision: 'base' }, { ...src, repo: 'acme/api', source_ref_id: 'ref1' },
    { ...src, revision: 'base', quote: 'not copied' },
  ] } });
  assert.ok(mixed.includes('Location: [reviewed] src/Ctrl.java:12-12, [base] src/Ctrl.java:12-12'));
  assert.ok(mixed.includes('// [base] src/Ctrl.java:12-12\nold()'));
  assert.ok(mixed.includes('// [reviewed] acme/api@ref1 src/Ctrl.java:12-12'));
  assert.doesNotMatch(mixed, /not copied/);
  assert.match(fixPrompt, /src\/Ctrl\.java:12-12/);
  assert.match(fixPrompt, /old\(\)/);
  assert.match(fixPrompt, /new\(\)/);

  // 3. advisorView
  const advRoot = new Element('div');
  advRoot.append(...app.__advisorView({
    advisor: {
      status: 'EXECUTED_PASS',
      clusters: [{
        cluster_id: 'C1',
        finding_ids: ['B1-technical-F1'],
        recommended_option_id: 'OPT1',
        rationale: 'Safest choice ' + evil,
        plan_steps: ['Step 1'],
        follow_up_pr: 'Clean up later',
        options: [{ id: 'OPT1', kind: 'minimal_patch', effort: 'low', risk: 'low', summary: 'Add guard', tradeoffs: 'Minimal' }],
      }],
    },
  }));
  assert.equal(elements(advRoot).filter((el) => ['img', 'script', 'iframe'].includes(el.tagName)).length, 0);
  assert.match(advRoot.textContent, /Solution advisor/i);
  assert.match(advRoot.textContent, /minimal_patch/);
  assert.ok(advRoot.textContent.includes(evil));

  // 4. handoffView
  const hoRoot = new Element('div');
  hoRoot.append(...app.__handoffView({ key: 'T-1', handoff: '# Handoff\n' + evil }));
  assert.equal(elements(hoRoot).filter((el) => ['img', 'script', 'iframe'].includes(el.tagName)).length, 0);
  assert.match(hoRoot.textContent, /Copy handoff/);
  assert.ok(hoRoot.textContent.includes(evil));

});

test('standard progress distinguishes reported zero from unknown and partial usage', async () => {
  const app=makeContext();
  await new Promise(resolve=>setImmediate(resolve));
  async function text(data) {
    return app.h('div',{},await app.prProgressView('one',{units:[],other:[],calls:2,
      tokens_in:0,tokens_out:0,missing_input:0,missing_output:0,...data})).textContent;
  }
  assert.match(await text({}),/tokens in 0 .* out 0/);
  assert.match(await text({missing_input:2,missing_output:1,missing_usage:2,tokens_out:4}),
    /tokens in unknown .* out 4 \(1 missing\)/);
  assert.match(await text({missing_input:1,missing_usage:1}),/tokens in 0 \(1 missing\) .* out 0/);
  assert.match(await text({tokens_in:null}),/tokens in unknown/);
  assert.match(await text({calls:0}),/No review receipts yet/);
  assert.match(await text({tokens_in:100,cached_input:60}),/60[.,]00% cached.*40 uncached/);
  assert.match(await text({tokens_in:10,cached_input:0}),/0[.,]00% cached.*10 uncached/);
  assert.match(await text({tokens_in:10,cached_input:null}),/Cache and uncached input unknown/);
  assert.match(await text({cached_input:0}),/No input tokens/);
  assert.doesNotMatch(await text({calls:0}),/uncached/);
  assert.doesNotMatch(await text({missing_input:undefined}),/uncached/);
  assert.match(await text({missing_input:undefined,missing_output:undefined,missing_usage:1}),
    /usage unknown for 1/);
});

test('impact distinguishes source reuse from Java analysis and model tokens', async () => {
  const app = makeContext();
  await new Promise(resolve=>setImmediate(resolve));
  const view = sourceAnalysis => app.h('div',{},app.impactView({sourceAnalysis})).textContent;
  const java = {status:'UNAVAILABLE',selected:0,total:8880,attempted:139,cached:null};
  const failed = view({java, index:{hits:10017,misses:4},prepMs:42608});
  for (const s of ['Unavailable','0 of 8,880','139','10,017 hits','4 misses','99.96%','42.61 s','token']) assert.ok(failed.includes(s),s);
  assert.doesNotMatch(failed,/100%|100\.00%|Head graph reused/);
  const scoped = view({java:{status:'PARTIAL',selected:268,total:8833,cached:true},index:{hits:0,misses:42}});
  for (const s of ['Partial','8,565','Head graph reused','0.00%']) assert.ok(scoped.includes(s),s);
  assert.match(view({java:{status:'DISABLED'}}),/Disabled/);
  assert.match(view({java:{status:'NOT_APPLICABLE'}}),/No indexed Java/);
  assert.match(view({index:{hits:1,misses:1}}), /50\.00% cache hit rate \(1 hit, 1 miss\)/);
  assert.match(view({index:{hits:1000000,misses:1}}), />99\.99%/);
  assert.match(view({index:{hits:1,misses:1000000}}), /<0\.01%/);
  assert.doesNotMatch(view({java:null,index:null,prepMs:null}),/0%|0 of|0 s/);
  assert.doesNotMatch(view(null),/Source index/);
});

test('graph limits keep retained direct checks distinct from omitted edges and missing answers', async () => {
  const app = makeContext();
  await new Promise(resolve=>setImmediate(resolve));
  const {impactView} = require('../src/web/data');
  const edge = {level:1,confidence:'resolved',from:{path:'ext.js',symbol:'use',line:7},to:{path:'api.js',symbol:'api'}};
  const impact = {scanned:3,truncated:true,max_edges:40,dropped_edges:12,dropped_resolved:3,
    changed:[{...edge.to,lines:[3,4]}],extra_callers:[edge]};
  const cells = ['compatible','cannot_determine','not_answered'].map((verdict,i)=>({
    ...edge,unit_id:'T'+i,caller:'C1',role:i===2?null:'technical',verdict,note:'note-'+i}));
  const packets = cells.slice(0,2).map(c=>({unit_id:c.unit_id,role:c.role,packet:{
    impact_verdicts:[{caller:c.caller,evidence:[{kind:'code',path:'ext.js',start_line:7,end_line:7,quote:c.note}]}]}}));
  const model = (changes={},rows=cells) => impactView({...impact,...changes},rows,packets);
  const view = m => app.h('div',{},app.impactView({impact:m})).textContent;
  const m = model();
  assert.doesNotMatch(view(m),/were not checked|No call sites found/);
  for (const part of ['12 edges beyond','40 per level','3 resolved','Additional direct records: 1',
    'Assigned checks: 3','Answered: 2','Inconclusive: 1','No valid answer: 1','ext.js:7','note-2'])
    assert.ok(view(m).includes(part),part);
  assert.equal(m.unlinkedChecks.length,0);
  assert.deepEqual(m.retainedChecks.map(c=>c.evidence[0]?.quote),['note-0','note-1',undefined]);
  for (const changes of [{extra_callers:[edge,edge]},{edges:[edge]}]) {
    const collision = model(changes);
    assert.equal(collision.unlinkedChecks.length,3);
    assert.equal(collision.retainedChecks.length,0);
    assert.match(view(collision),/without a unique match/);
  }
  assert.match(view(model({},null)),/Assignment and answer counts unavailable/);
  assert.match(view(model({},[])),/Assigned checks: 0/);
  assert.match(view(model({truncated:false})),/Additional direct records: 1/);
  assert.match(view(model({dropped_edges:1,dropped_resolved:1})),/1 edge beyond.*1 resolved match\./);
  assert.doesNotMatch(view(model({coverage:{gaps:[{reason:'EDGE_LIMIT',dropped:3}]}})),/12 edges beyond/);
  for (const patch of [{dropped_edges:0},{max_edges:null},{dropped_resolved:13},{dropped_edges:'12'}])
    assert.doesNotMatch(view(model(patch)),/edges beyond|were not checked/);
});

test('impact explains skipped source files without claiming caller coverage', async () => {
  const app = makeContext();
  await new Promise(resolve=>setImmediate(resolve));
  const {impactView} = require('../src/web/data');
  const coverage = {status:'PARTIAL',gaps:[{reason:'INDEX_SCOPE_LIMIT',skipped:7},{reason:'DEPTH_LIMIT'}]};
  const skipped = {count:7,cap:2,too_large:4,unreadable:1,
    by_dir:Array.from({length:7},(_,i)=>({dir:'<group'+i+'>',n:1,private:'ignored'}))};
  const model = (s,scanned=10) => impactView({scanned,coverage,index:{total:17,indexed:10,skipped:s}},[],[]);
  const view = m => app.h('div',{},app.impactView({impact:m})).textContent;
  const m = model(skipped);
  const text = view(m);
  for (const part of ['7 files skipped','10 of 17','Too large: 4','File limit: 2','Unreadable: 1',
    '<group4>','2 more','INDEX_SCOPE_LIMIT','DEPTH_LIMIT','Check for callers']) assert.ok(text.includes(part),part);
  assert.doesNotMatch(JSON.stringify(m),/group5|ignored/);
  for (const bad of [null,{cap:-1,too_large:7},{cap:'2'},{count:9},{by_dir:[]},
    {by_dir:[{dir:'x',n:7.1}]},{by_dir:[{dir:'x',n:7},{dir:'x',n:0}]}]) {
    const t = view(model(bad && {...skipped,...bad}));
    assert.match(t,/INDEX_SCOPE_LIMIT/);
    assert.doesNotMatch(t,/Too large:|files skipped/);
  }
  assert.doesNotMatch(view(model(skipped,9)),/files skipped/);
  assert.doesNotMatch(view(impactView({scanned:1,index:{total:1,indexed:1,
    skipped:{count:0,cap:0,too_large:0,unreadable:0,by_dir:[]}}},[],[])),/files skipped/);
});

test('impact shows differing caller verdicts and each unit note without choosing an answer', async () => {
  const app = makeContext();
  await new Promise(resolve=>setImmediate(resolve));
  const from = {path:'C.java',line:1,symbol:'C.run'}, to = {path:'A.java',symbol:'A.run'};
  const check = {from,to,caller:'C1',unit_id:'T1',role:'technical',verdict:'compatible',note:'first',evidence:[]};
  const second = {...check,unit_id:'B1',role:'business',verdict:'broken',note:'<second>'};
  const e = {from,to,check,additionalChecks:[second],confidence:'resolved',asked:true};
  const impact = {declarations:[{...to,lines:[2,3],callers:[e]}],ast_notes:[],tally:{},related:[],deeper:[],
    unlinkedChecks:[{...check,unit_id:'T9',role:null,verdict:'not_answered'}]};
  const view = () => app.h('div',{},app.impactView({impact})).textContent;
  assert.match(view(),/Different verdicts/);
  for(const text of ['T1/technical','B1/business','first','<second>','T9','no valid answer'])assert.ok(view().includes(text),text);
  e.additionalChecks = [{...second,verdict:'compatible'}];
  assert.doesNotMatch(view(),/Different verdicts/);
  assert.match(view(),/B1\/business/);
});

test('progress counts unit jobs by role within each status and pages only the selected role', async () => {
  const app = makeContext();
  await new Promise(resolve => setImmediate(resolve));
  const units = Array.from({length:2000}, (_,i) => ({
    unit:'U'+Math.floor(i/2), kind:'file', role:i%2 ? 'technical' : 'business',
    status:i%2 ? 'EXECUTED_PASS' : 'UNKNOWN',
  }));
  Object.assign(units[1], {status:'NOT_RUN', live:'accepted'});
  Object.assign(units[3], {status:'EXECUTED_FAIL', live:'running'});
  units[1998].live = 'unfinished';
  const box = app.unitBrowser('one', {context_id:'ctx',units});
  const buttons = () => elements(box).filter(e => e.tagName === 'button');
  function click(label) {
    const button = buttons().find(b => b.textContent === label);
    assert.ok(button, label);
    button.listeners.click();
  }
  click('Remaining ('+Number(1001).toLocaleString()+')');
  click('business ('+Number(1000).toLocaleString()+')');
  click('Next');
  const rows = () => elements(box).find(e => e.tagName === 'tbody').children;
  assert.equal(rows().length, 50);
  assert.equal(rows()[0].children[0].textContent, 'UnitU50');
  click('Issues (2)');
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].children[0].textContent, 'UnitU999');
  click('Running (1)');
  assert.match(box.textContent, /No matching unit jobs/);
  click('technical (1)');
  assert.equal(rows()[0].children[0].textContent, 'UnitU1');
  click('All ('+Number(2000).toLocaleString()+')');
  click('All roles ('+Number(2000).toLocaleString()+')');
  assert.equal(rows()[1].children[2].textContent, 'Roletechnical');
  const fresh = app.unitBrowser('one', {context_id:'ctx',units:units.slice(0,1)});
  fresh.unitView.show('Remaining', 10, 'technical');
  assert.equal(fresh.unitView.page, 0);
  assert.doesNotMatch(fresh.textContent, /All roles|No matching/);
});

test('progress keeps every role reachable and never rounds an incomplete batch up to 100%', async () => {
  const app = makeContext();
  await new Promise(resolve => setImmediate(resolve));
  const units = Array.from({length:2000}, (_,i) => ({
    unit:'U'+i, role:'technical', kind:'file', status:i === 1999 ? 'NOT_RUN' : 'EXECUTED_PASS',
  }));
  const data = {context_id:'ctx', units, other:[], calls:0};
  const root = app.h('div', {}, await app.prProgressView('one', data));
  assert.doesNotMatch(root.textContent, /100%/);
  const rows = () => elements(root).find(e => e.tagName === 'tbody').children;
  const next = elements(root).find(e => e.textContent === 'Next' && e.tagName === 'button');
  for (let i=0; i<40; i++) {
    assert.equal(rows().length, 50);
    rows().forEach((row,j) => assert.equal(row.children[0].textContent, 'UnitU'+(i*50+j)));
    if (i<39) next.listeners.click();
  }
  const remaining = elements(root).find(e => e.tagName === 'button' && e.textContent.startsWith('Remaining'));
  remaining.listeners.click();
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].children[0].textContent, 'UnitU1999');
  units[1999].status = 'EXECUTED_PASS';
  const full = app.h('div', {}, await app.prProgressView('one', data));
  assert.match(full.textContent, /100%/);
});

test('progress keeps attempts distinct from validation and includes unknown jobs in remaining work', async () => {
  const app = makeContext();
  await new Promise(resolve => setImmediate(resolve));
  const units = [
    {status:'EXECUTED_PASS'}, {status:'NOT_RUN',live:'accepted'},
    {status:'NOT_RUN',live:'running'}, {status:'INCONCLUSIVE'}, {status:'UNKNOWN'},
    {status:'EXECUTED_FAIL',live:'running'}, {status:'NOT_RUN',live:'rejected'},
    {status:'NOT_RUN',live:'unfinished'}, {status:'NOT_RUN',live:'failed'},
  ].map((u,i)=>({...u, unit:'U'+i, role:'technical',kind:'file'}));
  const root = app.h('div', {}, await app.prProgressView('one', {units, other:[], calls:0}));
  for (const [name, ids] of [['Running',[2,5]], ['Issues',[3,5,6,7,8]], ['Remaining',[2,3,4,5,6,7,8]], ['All',[0,1,2,3,4,5,6,7,8]]]) {
    const button = elements(root).find(e => e.tagName === 'button' && e.textContent.startsWith(name));
    button.listeners.click();
    const body = elements(root).find(e => e.tagName === 'tbody');
    assert.deepEqual(Array.from(body.children,row=>row.children[0].textContent),ids.map(i=>'UnitU'+i));
  }
  const empty = app.h('div', {}, await app.prProgressView('one',{units:[],other:[],calls:0}));
  assert.match(empty.textContent,/Planning/);
});

function readingCase() {
  const quote = '  a < b && c\n  <img src=x>  ';
  const site = { kind: 'code', path: 'sub/a & b.js', start_line: 4, end_line: 5, quote };
  const meta = { id: 'F1', severity: 'P2', state: 'stands', title: 'A report', votes: 1,
    detail: { title: 'A report', trigger: { given: 'A retry.', when: 'The response is lost.', then: 'The client calls twice.' },
      impact: 'A second charge is possible.', asis: 'Retries', tobe: 'One effect',
      authority: { kind: 'inferred', id: 'A1' }, confidence: 'LIKELY', fix: { kind: 'code_change', asis: 'x', tobe: 'y', reason: 'Check first' },
      evidence: [site, { ...site, start_line: 8, end_line: 9 }, { ...site, revision: 'base' },
        { ...site, repo: 'other/app', source_ref_id: 'ref2' }, { ...site, path: 'other/a & b.js' }],
      verification: { method: 'inspected', detail: 'Read the caller.', evidence: [site] },
      evidence_links: { graph_status: 'PARTIAL', limitations: ['Unknown retry limit <img>'],
        sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'counter' }] } },
    rebuttal: { verdict: 'FINDING_STANDS', defense_attempted: 'Looked for a guard.', reason: 'A separate request is possible.', evidence: [site] } };
  return { id: 'acme__app__1', identity: { repo: 'acme/app', pr: 1, head_sha: 'head' },
    validation: { context_id: 'ctx', status: 'EXECUTED_PASS', complete: true, counts: { P2: 1 } }, findings: [meta] };
}

test('pinned citation compares only the requested lines and preserves the original quote', async () => {
  const app = makeContext();
  await new Promise(resolve => setImmediate(resolve));
  for (const [quote, lines, expected] of [
    ['return "A  B";', ['    return "A  B";','}'], /Quote found verbatim/],
    ['return "A B";', ['    return "A  B";','}'], /Whitespace differs/],
    ['return "A B";', ['return "A\\tB";','}'], /Quote differs/],
    ['return "A B";', ['unrelated','}'], /Quote differs/],
    ['a\nb', ['  a','  b'], /Whitespace differs/],
    ['a\nb', ['a\r','b\r'], /Whitespace differs/],
    ['<img>', ['a\tb','}'], /Quote differs/],
    ['a', ['a'], /Comparison unavailable/],
    ['   ', ['a','b'], /Comparison unavailable/],
  ]) {
    const d = readingCase(), m = d.findings[0];
    m.detail.evidence[0].quote = quote;
    const before = JSON.stringify(d), card = app.findingCard(d, m, []);
    let calls = 0;
    app.fetch = async () => {
      calls++;
      return { ok:true, json: async () => ({
        from:3, sha:'head', path:'sub/a & b.js', revision:'reviewed', highlight:[4,5], lines:[quote,...lines],
      }) };
    };
    const button = elements(card).find(el => el.tagName === 'button' && el.textContent.includes('a & b.js:4'));
    await button.listeners.click();
    assert.match(card.textContent, expected);
    assert.equal(elements(card).filter(el => el.tagName === 'img').length, 0);
    if (quote === '<img>') assert.match(card.textContent, /a→b/);
    if (lines[0].includes('A  B') && quote.includes('A B')) assert.match(card.textContent, /A··B/);
    await button.listeners.click();
    assert.doesNotMatch(card.textContent, expected);
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(d), before);
  }
});

test('workspace requests the exact cited file, revision, context and line range by default', async () => {
  const app = makeContext();
  await new Promise(resolve => setImmediate(resolve));
  const d = readingCase();
  const url = app.workspaceLink(d, 'F1', { source: '2' });
  app.location = { hash: url };
  app.history = { replaceState() {} };
  const seen = [];
  app.fetch = async (path, options) => {
    assert.equal(options.method, 'GET');
    if (path.includes('/source?')) seen.push(Object.fromEntries(new URL(path, 'http://localhost').searchParams));
    return { ok: true, json: async () => path.includes('/source?') ? { sha: 'base', lines: [], from: 1 } : d };
  };
  await app.renderWorkspace(url.split('/workspace/')[1], new AbortController().signal);
  assert.deepEqual(seen, [{ finding_diff: '1', path: 'sub/a & b.js', start: '4', end: '5', context: 'ctx', revision: 'base', repo: '', source_ref_id: '' }]);
});

test('a regression draft keeps conflicting claims separate and copies the preview on request', async () => {
  const app = makeContext(), d = readingCase(), m = d.findings[0];
  m.detail.asis = 'Only one call. <img>';
  const before = JSON.stringify(d);
  let copied;
  app.copyText = value => { copied = value; };
  const card = app.findingCard(d, m, []);
  const panel = elements(card).find(el => el.tagName === 'details' && el.textContent.startsWith('Draft regression test'));
  assert.ok(panel);
  assert.equal(copied, undefined);
  const preview = elements(panel).find(el => el.tagName === 'pre').textContent;
  assert.match(preview, /acme\/app.*F1.*stands/);
  assert.match(preview, /Context ctx/);
  assert.match(preview, /Given A retry\.\nWhen The response is lost\./);
  assert.match(preview, /Reported outcome.*The client calls twice/);
  assert.match(preview, /Current behavior.*Only one call\. <img>/);
  assert.match(preview, /Expected.*inferred.*One effect/);
  assert.match(preview, /Unknown retry limit/);
  assert.match(preview, /sub\/a & b.js:4–5 \(base\)/);
  assert.match(preview, /other\/app@ref2/);
  assert.doesNotMatch(preview, /<img src=x>|Check first/);
  assert.equal(elements(panel).some(el => el.tagName === 'img'), false);
  await elements(panel).find(el => el.tagName === 'button').listeners.click();
  assert.equal(copied, preview);
  assert.equal(JSON.stringify(d), before);
  m.detail.trigger = {};
  assert.doesNotMatch(app.findingCard(d, m, []).textContent, /Draft regression test/);
});

test('a finding distinguishes reported impact, inspection, contrary sources and missing proof', async () => {
  const app = makeContext();
  const d = readingCase(), m = d.findings[0];
  const before = JSON.stringify(d);
  const card = app.findingCard(d, m, []);
  const text = card.textContent;
  assert.match(text, /Code inspection/);
  assert.match(text, /Expected behavior is inferred/);
  assert.match(text, /Unknown retry limit <img>/);
  assert.match(text, /Counter-evidence/);
  assert.match(text, /Looked for a guard/);
  assert.match(text, /2 references to sub\/a & b.js/);
  assert.equal(elements(card).filter(el => el.tagName === 'img').length, 0);
  const picker = elements(card).find(el => el.attributes['aria-label'] === 'Challenge the finding');
  assert.ok(picker);
  picker.value = 'guard';
  picker.listeners.change();
  assert.match(card.textContent, /Hypothesis only/);
  assert.match(card.textContent, /8–9/);
  assert.equal(JSON.stringify(d), before);
  const citation = elements(card).find(el => el.tagName === 'button' && el.textContent.includes('a & b.js:4'));
  app.fetch = async () => ({ ok: false, json: async () => ({ error: 'Source unavailable' }) });
  await citation.listeners.click();
  assert.match(card.textContent, /Source unavailable/);
  assert.ok(elements(card).some(el => el.tagName === 'pre' && el.textContent === m.detail.evidence[0].quote));
});

test('missing or blocked checks never become a tested scenario or a made-up alternative', () => {
  const app = makeContext(), d = readingCase(), m = d.findings[0];
  delete m.detail.evidence_links;
  delete m.rebuttal;
  m.detail.evidence = [];
  m.detail.trigger = {};
  m.detail.authority = { kind: 'requirement', id: 'QA' };
  m.detail.verification = { method: 'environment_blocked', detail: 'No fixture.' };
  const card = app.findingCard(d, m, []);
  assert.match(card.textContent, /Environment blocked/);
  assert.match(card.textContent, /No fixture/);
  assert.match(card.textContent, /No evidence attached/);
  assert.doesNotMatch(card.textContent, /Hypothesis only|undefined|Test passed/);
  assert.equal(elements(card).some(el => el.attributes['aria-label'] === 'Challenge the finding'), false);
});

test('reported execution is distinct from a passing test and source links keep related repo identity', () => {
  const app = makeContext(), d = readingCase(), m = d.findings[0];
  const reader = vm.runInContext('FindingReader', app);
  m.detail.verification.method = 'executed';
  const card = app.findingCard(d, m, []);
  assert.match(card.textContent, /Execution reported/);
  assert.doesNotMatch(card.textContent, /Test passed|Execution of this scenario is unconfirmed/);
  const related = new URL(reader.sourceUrl(d, m.detail.evidence[3]), 'http://localhost');
  assert.equal(related.searchParams.get('repo'), 'other/app');
  assert.equal(related.searchParams.get('source_ref_id'), 'ref2');
  assert.equal(related.searchParams.get('path'), 'sub/a & b.js');
  m.detail.verification.method = 'not_run';
  assert.match(reader.scenario(m.detail).textContent, /Not run/);
  delete m.detail.verification;
  assert.match(reader.scenario(m.detail).textContent, /Verification unknown/);
});

// Reading progress belongs to a validated report in this browser tab. A
// change to feedback or a gate version alone does not change the evidence.
function readingTab(app) {
  const data = new Map();
  app.sessionStorage = { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) };
  const d = readingCase();
  d.gate = { version: 'gate-v1' };
  d.validation.validated_at = '2026-12-15T01:00:00Z';
  d.judgements = { hashes: { F1: 'hash-one' }, entries: [], labels: [] };
  return { data, d, notes: vm.runInContext('ReviewNotes', app) };
}

function openDraft(panel) {
  const draft = elements(panel).find(el => el.className === 'fold compose');
  draft.open = true;
  draft.listeners.toggle();
  return panel;
}

test('resume moves keyboard focus and the viewport to the cited line or the saved quote', () => {
  const app = makeContext();
  for (const hasLine of [true, false]) {
    const preview = new Element('div'), line = new Element('span');
    preview.querySelector = q => hasLine && q === '.ws-highlight' ? line : null;
    const target = hasLine ? line : preview;
    let focused = false, position;
    target.focus = options => { focused = options.preventScroll; };
    target.scrollIntoView = options => { position = options.block; };
    app.revealReadingPosition(preview);
    assert.equal(target.attributes.tabindex, '-1');
    assert.equal(focused, true);
    assert.equal(position, hasLine ? 'center' : 'start');
  }
});

test('a resume link and a workspace reload both stop before reading a replaced source', async () => {
  const app = makeContext();
  await new Promise(resolve => setImmediate(resolve));
  const { d, notes } = readingTab(app);
  const reading = notes.open(d);
  const next = structuredClone(d);
  next.judgements.hashes.F1 = 'different';
  for (const resume of [true, false]) {
    reading.remember(d.findings[0], 1);
    const href = resume ? elements(reading.banner).find(el => el.tagName === 'a').attributes.href :
      app.workspaceLink(d, 'F1', { source: 1 });
    const fetches = [];
    app.location = { hash: href, replace(value) { this.hash = value; } };
    app.history = { replaceState() {} };
    app.fetch = async path => { fetches.push(path); return { ok: true, json: async () => next }; };
    await app.renderWorkspace(href.split('/workspace/')[1], new AbortController().signal);
    assert.equal(app.location.hash, '#/pr/' + d.id);
    assert.deepEqual(fetches, ['/api/prs/' + d.id + '?view=workspace']);
  }
});

test('reading progress restores the exact source without storing code or draft content', () => {
  const app = makeContext();
  const { data, d, notes } = readingTab(app);
  const one = notes.open(d), m = d.findings[0];
  one.remember(m, 1, true);
  const panel = openDraft(one.tools(m));
  const marker = elements(panel).find(el => el.attributes['aria-label'] === 'My reading status');
  marker.value = 'evidence';
  marker.listeners.change();
  const draft = elements(panel).find(el => el.tagName === 'textarea');
  draft.value = 'A private draft <script>';
  draft.listeners.input();
  const raw = [...data.values()].join('');
  assert.doesNotMatch(raw, /a & b\.js|second charge|A private draft|<script>|src=x/);
  const next = notes.open({ ...d, gate: { version: 'gate-v2', decision: 'rejected' } });
  assert.match(next.banner.textContent, /Continue reading.*a & b.js:8–9/);
  assert.match(next.banner.textContent, /Need evidence/);
  const href = elements(next.banner).find(el => el.tagName === 'a').attributes.href;
  const params = new URLSearchParams(href.split('?')[1]);
  for (const [key, expected] of Object.entries({ context: 'ctx', finding: 'F1', source: '1', reading: 'code', resume: '1' })) {
    assert.equal(params.get(key), expected);
  }
  assert.equal(next.matches(m, 1), true);
  assert.equal(next.matches(m, 0), false);
  assert.equal(notes.open({ ...d, id: d.id + '~different' }).last, null);
  const clear = elements(next.banner).find(el => el.tagName === 'button');
  clear.listeners.click();
  assert.equal(notes.open(d).last, null);
  assert.equal(data.size, 0);
});

test('changed inputs, missing sources and new findings invalidate old reading positions', () => {
  const app = makeContext();
  const { d, notes } = readingTab(app);
  for (const patch of [
    r => { r.identity.head_sha = 'other'; },
    r => { r.validation.context_id = 'different'; },
    r => { r.validation.validated_at = 'later'; },
    r => { r.validation.evidence_digest = 'new'; },
    r => { r.judgements.hashes.F1 = 'replacement'; },
    r => { r.findings[0].detail.evidence.length = 0; },
    r => { r.findings.length = 0; },
  ]) {
    notes.open(d).remember(d.findings[0], 1);
    const changed = structuredClone(d);
    patch(changed);
    const current = notes.open(changed);
    assert.equal(current.last, null);
    assert.match(current.banner.textContent, /reading position.*cleared/i);
    assert.doesNotMatch(current.banner.textContent, /Continue reading/);
    assert.equal(notes.open(d).last, null);
  }
});

test('storage errors and malformed bookmarks cannot block review or restore an invalid source', () => {
  const app = makeContext();
  const { d, data, notes } = readingTab(app);
  notes.open(d).remember(d.findings[0], 1);
  const [key] = data.keys();
  data.set(key, '{');
  assert.equal(notes.open(d).last, null);
  app.sessionStorage = { getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); } };
  const local = notes.open(d);
  local.remember(d.findings[0], 1);
  assert.match(local.banner.textContent, /until reload/i);
  assert.equal(notes.open(d).last.source, 1);
  assert.equal(notes.open({ ...d, legacyUnbound: true }).tools(d.findings[0]), null);
  assert.equal(notes.open({ ...d, validation: null }).tools(d.findings[0]), null);
  assert.equal(notes.open(d).tools({ ...d.findings[0], state: 'preliminary' }), null);
});

test('author preview copies only an explicit draft with selected intent and preserves custom wording', async () => {
  const app = makeContext();
  const { d, notes, data } = readingTab(app);
  const before = JSON.stringify(d);
  let copied;
  app.copyText = text => { copied = text; };
  const reading = notes.open(d);
  const find = (root, label) => elements(root).find(el => el.attributes['aria-label'] === label);
  const panel = reading.tools(d.findings[0]);
  assert.equal(elements(panel).some(el => el.tagName === 'textarea'), false);
  openDraft(panel);
  const observation = find(reading.observation(d.findings[0]), 'Private observation');
  observation.value = 'A private observation';
  observation.listeners.input();
  const intent = find(panel, 'Comment intent'), draft = find(panel, 'Comment text'), priority = find(panel, 'Requested timing');
  const preview = find(panel, 'Author preview');
  assert.match(preview.textContent, /Question · For discussion/);
  draft.value = 'Why? <img onerror=x>';
  draft.listeners.input();
  assert.match(preview.textContent, /Why\? <img onerror=x>/);
  intent.value = 'test';
  intent.listeners.change();
  priority.value = 'before';
  priority.listeners.change();
  assert.match(preview.textContent, /Test request · Before merge/);
  assert.match(draft.value, /test/i);
  assert.equal(copied, undefined);
  const copy = elements(panel).find(el => el.textContent === 'Copy comment');
  await copy.listeners.click();
  assert.equal(copied, preview.textContent);
  assert.doesNotMatch(copied, /Why\?|<img|gate-v1|A private observation/);
  intent.value = 'question';
  intent.listeners.change();
  assert.equal(draft.value, 'Why? <img onerror=x>');
  assert.equal(elements(panel).some(el => el.tagName === 'img'), false);
  assert.equal(JSON.stringify(d), before);
  const again = openDraft(notes.open(d).tools(d.findings[0]));
  assert.equal(find(again, 'Comment text').value, draft.value);
  assert.doesNotMatch([...data.values()].join(''), /Why\?|<img|private observation/);
  const replacement = structuredClone(d);
  replacement.judgements.hashes.F1 = 'new';
  assert.doesNotMatch(openDraft(notes.open(replacement).tools(replacement.findings[0])).textContent, /Why\?|<img/);
});

test('workspace opens the most urgent open finding, preserving the full history', () => {
  const app = makeContext();
  const rows = [
    { id: 'old', severity: 'P1', state: 'withdrawn', detail: {} },
    { id: 'copy', severity: 'P1', duplicate_of: 'b', detail: {} },
    { id: 'a', severity: 'P3', detail: {} },
    { id: 'b', severity: 'P2', detail: {} },
    { id: 'c', severity: 'P2', detail: {} },
    { id: 'alias', severity: 'P1', canonical: false, detail: {} },
  ];
  assert.equal(app.workspaceStart(rows).id, 'b');
  assert.equal(app.workspaceStart(rows.slice(0, 2)), undefined);
  for (const [group, count] of Object.entries({open: 3, all: 6, withdrawn: 1, duplicates: 2}))
    assert.equal(rows.filter(x => app.inFindingGroup(x, group)).length, count);
  assert.equal(app.workspaceStart([{severity:'P1'}, rows[2]]).id, 'a');
});

test('standard review limits separate calls, estimated input and missing configuration', () => {
  const app = makeContext();
  const text = (limits, batch = false) => app.reviewLimitSummary(limits, batch).textContent;
  assert.match(text({ calls: 32, input: 1750000 }), /Calls 32.*Input tokens 1,750,000/);
  assert.match(text({ calls: 32, input: 1750000 }), /estimate/i);
  assert.match(text({ calls: 0, input: 0 }, true), /per PR.*Calls uncapped.*Input tokens uncapped/);
  assert.match(text({ calls: 7, input: null }), /Calls 7.*Input tokens unknown/);
  assert.match(text(), /Calls unknown.*Input tokens unknown/);
  assert.doesNotMatch(text({ calls: -1, input: 'bad' }), /uncapped|-1|bad/);
});

test('read a pasted expectation once without generated filler or a formal approval', async () => {
  const app = makeContext();
  const key = 'PASTE' + 'A'.repeat(24) + '-0';
  const copy = 'Giữ nguyên phí sau khi thanh toán.';
  const req = {items:[{id:'AC1',given:'the change described by the ticket is in place',when:'this criterion applies',
    then:copy,evidence:{quote:copy,source:'ticket'}},
    {id:'AC2',given:'Address changed',when:'Quote failed',then:'Keep old address',kind:'inferred'}],
    extraction:'deterministic',sources:['ticket']};
  const t = {key,stages:{intake:{},spec:{mode:'lightweight',missing_dimensions:2}},state:'LIGHTWEIGHT_READY',
    handoff:'# Raw developer handoff',requirements:req,usage:{calls:0,input_tokens:0},gates:{},evidence:'# Delivery'};
  const {state,renderTicket}=vm.runInContext('({state,renderTicket})',app);
  state.config={repos:[]};
  app.location={hash:'#/ticket/'+key};
  app.fetch=async url=>url.endsWith(key)?{ok:true,json:async()=>t}:{ok:false,json:async()=>({error:'unavailable'})};
  await renderTicket(key);
  const main=app.document.getElementById('main');
  const content = main.textContent;
  assert.doesNotMatch(content,/Not built yet|Stops at the SPEC gate|Approve spec|Reject and rebuild/);
  const brief=elements(main).find(el=>el.className==='requirements-brief');
  assert.ok(brief);
  assert.equal(brief.textContent.split(copy).length,2);
  assert.doesNotMatch(brief.textContent,/this criterion applies|the change described/);
  assert.match(brief.textContent,/Address changed/);
  assert.match(brief.textContent,/Quote failed/);
  assert.match(brief.textContent,/Inferred/);
  assert.ok(content.indexOf(copy)<content.indexOf('Continue'));
  assert.match(content,/Raw developer handoff/);
  assert.match(content,/this criterion applies/);
});

test('a SPEC reader compares both sides of a boundary before a version decision', () => {
  const app=makeContext();
  const feature={id:'F1',name:'Refund',variables:[{id:'amount',unit:'USD'}],
    decision_table:[{rule:'R1',label:'CONFIRMED',conditions:{},results:{approver_count:'2'}}],
    scenarios:[{id:'S1',kind:'gap',values:{amount:'500.00'},rules:[],expected:'UNSPECIFIED'},
      {id:'S2',kind:'rule',values:{amount:'500.01'},rules:['R1'],expected:'approver_count=2'}],
    boundaries:[{variable:'amount',scenarios:['S1','S2']}]};
  const spec={requirement_items:[{id:'AC1',then:'Two approvers above 500.'}],features:[feature],warnings:[],questions:[]};
  const t={spec,gates:{},stages:{},requirements:{items:[{id:'AC1',then:'Unrelated new extraction'}]}};
  const render=()=>app.specDecision('ABC-1',t);
  const text=render().textContent;
  assert.match(text,/500.00 USD.*No rule.*500.01 USD.*[Aa]pprover count.*2.*Approve spec/s);
  assert.doesNotMatch(text,/Unrelated new extraction/);
  feature.scenarios[0].kind='contradiction';
  feature.scenarios[1].values.amount='<img>';
  feature.decision_table[0].label='INFERRED';
  const mixed=render();
  assert.match(mixed.textContent,/Conflicting rules/);
  assert.match(mixed.textContent,/<img>.*Inferred/s);
  assert.ok(!elements(mixed).some(el=>el.tagName==='img'));
  feature.scenarios.pop();
  assert.match(render().textContent,/Example unavailable/);
  delete feature.boundaries;
  assert.doesNotMatch(render().textContent,/Boundary examples/);
});

test('boundary comparisons preserve the other inputs and the recorded result on overlapping rules', () => {
  const app = makeContext();
  const scenario = {id:'S2', kind:'rule', values:{days:'30', plan:'Team'}, rules:['A','B'], expected:'fee=waived'};
  const feature = {name:'Expiry', variables:[{id:'days',unit:'days'},{id:'plan'}],
    scenarios:[scenario, {id:'S1', kind:'conflict', values:{days:'29',plan:'Team'}, rules:[], expected:'CONFLICT (A vs B)'}],
    decision_table:[{rule:'A', results:{fee:'first match'}, label:'CONFIRMED'},
      {rule:'B', results:{fee:'waived'}, label:'INFERRED'}],
    boundaries:[{variable:'days', scenarios:['S1','S2']}]};
  const draw = () => app.boundaryExamples([feature]).textContent;
  assert.match(draw(), /29 days.*plan.*Team.*Conflicting rules.*30 days.*Inferred.*waived/s);
  assert.doesNotMatch(draw(), /first match/);
  scenario.expected = 'fee=needs discussion';
  assert.match(draw(), /fee=needs discussion/);
  assert.doesNotMatch(draw(), /waived/);
  scenario.rules = ['missing'];
  assert.match(draw(), /Check the source/);
});

test('saved requirements with incomplete stages never claim readiness or a source', () => {
  const app = makeContext();
  const items = Array.from({length:120}, (_,i) => ({id:'AC'+i, then:'Keep '+i, kind:'inferred'}));
  const view = app.requirementsBrief({state:'IN_PROGRESS', requirements:{items}});
  assert.match(view.textContent, /Saved requirements only.*Inferred.*No source quote.*More requirements \(114\).*Keep 119/s);
  assert.doesNotMatch(view.textContent, /Use these criteria/);
});

test('SPEC shows the source, assumptions and open questions before approval', () => {
  const app = makeContext();
  const item = { id: 'AC1', then: 'Derived interpretation', evidence: { source: 'ticket', quote: '<img> Keep the original text' } };
  const spec = { requirement_items: [item], features: [{ id: 'F1', name: 'Fees', decision_table: [
    { rule: 'R1', label: 'INFERRED', conditions: { amount: ['Zero'] }, results: { fee: 'Waived' } },
  ] }], questions: [{ feature: 'F1', id: 'Q1', kind: 'gap', text: 'What if missing?' }], warnings: ['Check source'] };
  const render = () => app.specDecision('ABC-1', { spec, gates: {}, stages: {} });
  const view = render();
  const text = view.textContent;
  const at = text.indexOf('Approve spec');
  assert(at > 0);
  for (const term of ['AC1', '<img> Keep the original text', 'Derived interpretation', 'Inferred', 'Zero', 'Waived', 'Q1', 'What if missing?', 'Check source'])
    assert(text.includes(term) && text.indexOf(term) < at, term);
  const hasImage = node => node.tagName === 'img' || node.children.some(hasImage);
  assert.equal(hasImage(view), false);
  delete item.evidence;
  assert.match(render().textContent, /No source quote/);
  spec.requirement_items = [];
  assert.match(render().textContent, /No requirement items/);
  spec.requirement_items = Array.from({ length: 120 }, (_, i) => ({ ...item, id: 'AC' + i }));
  assert.match(render().textContent, /AC119/);
});

test('batch scope deduplicates PRs in selection order', () => {
  const app = makeContext();
  assert.equal(app.reviewScope('12, 12', false).batch, false);
  assert.deepEqual([...app.reviewScope('15 12 15', false).numbers], [15, 12]);
  assert.equal(app.reviewScope('12, 15', true).batch, false);
});

test('preview readiness tracks the latest request and its exact options', () => {
  const guard = makeContext().previewGuard();
  const old = guard.begin('P2');
  const current = guard.begin('P3');
  assert.equal(guard.accept(old), false);
  assert.equal(guard.ready('P3'), false);
  assert.equal(guard.accept(current), true);
  assert.equal(guard.ready('P2'), false);
  assert.equal(guard.ready('P3'), true);
  guard.begin('P3');
  assert.equal(guard.ready('P3'), false);
});

test('evaluation selection starts empty and excludes cases with errors', () => {
  const picks = makeContext().evaluationPicks([{id:'ok',errors:[]},{id:'bad',errors:['missing']}]);
  assert.equal(picks.ok.getAttribute('checked'), null);
  assert.equal(picks.ok.getAttribute('aria-label'), 'Select ok');
  assert.equal(picks.bad, undefined);
});

test('tab selection and keyboard movement expose a single active review tab', () => {
  const app = makeContext();
  let selected, focused;
  const bar = app.tabList('', x => x, ['Summary','Findings','Coverage'], 'Summary', x => { selected=x; });
  const buttons = elements(bar).filter(e => e.getAttribute('role') === 'tab');
  assert.equal(buttons.length, 3);
  assert.deepEqual(buttons.map(b => b.getAttribute('aria-selected')), ['true','false','false']);
  assert.deepEqual(buttons.map(b => b.getAttribute('tabindex')), ['0','-1','-1']);
  app.location = {hash:'#/pr/sample'};
  for (const b of buttons) {
    assert.equal(b.getAttribute('aria-controls'), 'review-panel');
    b.focus = () => { focused = b.textContent; };
    b.click = () => b.listeners.click();
  }
  for (const [key,expected] of [['ArrowRight','Findings'],['ArrowLeft','Coverage'],['End','Coverage']]) {
    buttons[0].listeners.keydown({key,preventDefault(){}});
    assert.equal(focused,expected);
    assert.equal(selected,expected);
  }
  buttons[2].listeners.keydown({key:'Home',preventDefault(){}});
  assert.equal(focused,'Summary');
});

test('a failed publish preview keeps the write button disabled and offers retry', async () => {
  const app = makeContext();
  app.fetch = async () => ({ok:false,json:async()=>({error:'No preview'})});
  await new Promise(resolve => setImmediate(resolve)); // Let the offline boot failure finish first.
  await app.openPublish({id:'sample',identity:{repo:'demo/shop',pr:1}});
  await new Promise(resolve => setImmediate(resolve));
  const main = app.document.getElementById('main');
  const button = elements(main).find(el => el.textContent === 'Create pending review');
  assert.equal(button.getAttribute('disabled'), '');
  assert.match(main.textContent,/Retry preview/);
});

test('cleanup starts disabled, unlocks for the previewed options and resets on changes', async () => {
  const app = makeContext();
  app.fetch = async () => ({ok:true,json:async()=>({id:'preview'})});
  const panel = app.diskPanel();
  const fields = elements(panel);
  const days = fields.find(el => el.getAttribute('type') === 'number');
  const preview = fields.find(el => el.textContent === 'Preview');
  const clean = fields.find(el => el.textContent === 'Clean up');
  assert.equal(clean.disabled,true);
  days.reportValidity = () => true;
  const report = fields.find(el => el.getAttribute('role') === 'status');
  report.isConnected = true;
  let end;
  app.followJob = (id,opts) => { end = opts.onEnd; };
  await preview.listeners.click();
  end({status:'failed'});
  assert.equal(clean.disabled,true);
  await preview.listeners.click();
  end({status:'succeeded'});
  assert.equal(clean.disabled,false);
  days.oninput();
  assert.equal(clean.disabled,true);
});

function scopePreview(files) {
  const included = files.filter(f=>f.state==='included');
  return {kind:'repository',status:'PLANNED',project:'org/app',sha:'a'.repeat(40),evidence_mode:'literal',
    files,minimum_calls:included.length,coverage:{units:included.length,tracked:files.length,eligible:included.length,
      source_bytes:included.reduce((n,f)=>n+f.bytes,0),test_pairs:0,paired_in_unit:0,
      excluded:files.filter(f=>f.state==='excluded').length,withheld:files.filter(f=>f.state==='gap').length}};
}

test('preview comparison preserves both directions and distinguishes a withheld path from a reviewed file',()=>{
  const app=makeContext();
  const files=['A','a','<test>','stable'].map(path=>({path,state:'included',bytes:5}));
  const excluded=f=>({...f,state:'excluded',reason:'excluded_by_user'});
  const before=scopePreview([files[0],excluded(files[1]),{...files[2],state:'gap',reason:'binary_guess'},files[3]]);
  const after=scopePreview([files[3],excluded(files[2]),files[1],excluded(files[0])]);
  const original=JSON.stringify([before,after]);
  const result=app.scopeComparison(before,after).textContent;
  assert.match(result,/1 left scope/);
  assert.match(result,/1 entered scope/);
  assert.match(result,/1 withheld → excluded/);
  assert.match(result,/<test>.*withheld.*excluded_by_user/);
  assert.doesNotMatch(result,/stable/);
  assert.equal(JSON.stringify([before,after]),original);
  assert.match(app.scopeComparison(before,before).textContent,/No file status changes/);
});

test('preview comparison rejects conflicting snapshots and incomplete or duplicate inventories',()=>{
  const app=makeContext();
  const a=scopePreview(['X','Y'].map(path=>({path,state:'included',bytes:0})));
  assert.equal(typeof app.scopeComparison,'function');
  for(const change of [{project:'other/app'},{sha:'b'.repeat(40)},{evidence_mode:'id'},{status:'EXECUTED_PASS'},
      {files:[a.files[0],a.files[0]]},{files:[]},{minimum_calls:0},{coverage:{...a.coverage,eligible:0}},
      {files:[a.files[0],{...a.files[1],state:'unknown'}]}])
    assert.throws(()=>app.scopeComparison(a,{...a,...change}),/preview/i);
});

test('repository continuation counts pending jobs once and keeps a partial call budget available',()=>{
  const app=makeContext();
  vm.runInContext('state.config={workers:2}',app);
  const check=unit=>({unit,verdict:'not_answered'});
  const doc={project:'org/repo',checks:[check('U1'),check('U1'),check('U2')],
    findings:[{id:'U3-F1'},{id:'U3-F2'},{id:'U4-F1',assessment:{verdict:'supported'}}]};
  const form=app.repositoryStart(doc,false);
  assert.match(form.textContent,/3 pending jobs/);
  assert.match(form.textContent,/2 review jobs .*3 unanswered ranges/);
  assert.match(form.textContent,/1 assessment job .*2 pending findings/);
  const limit=form.children.find(c=>c.className==='mode-grid').children[1].children.at(-1);
  const submit=form.children.at(-1).children[0];
  for(const value of ['2','3','1','']){
    limit.value=value;
    limit.listeners.input();
    assert.equal(form.textContent.includes('below the pending job count'),value==='2'||value==='1');
    assert.equal(limit.value,value);
    assert.ok(!submit.disabled);
  }
  doc.checks=[];
  assert.match(app.repositoryStart(doc,false).textContent,/1 pending job\b/);
  assert.doesNotMatch(app.repositoryStart({coverage:{eligible:1},minimum_calls:1},true).textContent,/pending job/);
});

test('answered but uncertain checks do not offer a paid retry',()=>{
  const app=makeContext();
  const doc={checks:[{unit:'U1',verdict:'cannot_determine'}],
    findings:[{id:'U1-F1',assessment:{verdict:'cannot_determine'}}]};
  const notice=app.repositoryStart(doc,false);
  assert.ok(notice);
  assert.match(notice.textContent,/No pending jobs/);
  assert.match(notice.textContent,/1 range .*1 assessment/);
  assert.doesNotMatch(notice.textContent,/Continue remaining work/);
  assert.equal(app.repositoryStart({checks:[],findings:[]},false),null);
});

test('repository assessment filters intersect with severity and reset without removing claims or gaps',()=>{
  const app=makeContext();
  const findings=['supported','disputed','cannot_determine',null,'disputed','future'].map((verdict,i)=>({
    id:'U1-F'+(i+1),title:'Claim '+i,severity:i===4?'P3':i===1?'P1':'P2',trigger:'t',impact:'i',fix:'Proposed '+i,
    evidence:[{path:'file',line:i+1,quote:'<source>'}],
    assessment:verdict?{verdict,reason:'Reason '+i,evidence:[]}:null,
  }));
  const doc={findings,gaps:[{reason:'still missing'}]},before=JSON.stringify(doc);
  const nodes=app.repositoryFindings(doc).flat(Infinity).filter(Boolean);
  const controls=nodes.find(n=>n.tagName==='div');
  assert.ok(controls);
  const select=controls.children[0].children.at(-1),high=controls.children[1].children[0],reset=controls.children[2];
  const cards=nodes.filter(n=>n.tagName==='article');
  const visible=()=>Array.from(cards,(c,i)=>c.hidden?null:i).filter(i=>i!==null);
  assert.deepEqual(visible(),[0,1,2,3,4,5]);
  select.value='unresolved';select.listeners.change();
  assert.deepEqual(visible(),[1,2,3,4]);
  high.checked=true;high.listeners.change();
  assert.deepEqual(visible(),[1,2,3]);
  assert.match(controls.textContent,/Showing 3 of 6/);
  for(const [value,i] of [['supported',0],['disputed',1],['cannot_determine',2],['pending',3]]){
    select.value=value;select.listeners.change();
    assert.deepEqual(visible(),[i]);
  }
  reset.listeners.click();
  assert.deepEqual(visible(),[0,1,2,3,4,5]);
  assert.equal(high.checked,false);
  assert.equal(select.value,'all');
  assert.equal(JSON.stringify(doc),before);
  assert.match(nodes.at(-1).textContent,/still missing/);
});

test('repository triage shows the assessment before advice and preserves an empty report',()=>{
  const app=makeContext();
  const nodes=app.repositoryFindings({findings:[{id:'U2-F1',title:'Claim',severity:'P2',evidence:[],fix:'Do this',
    assessment:{verdict:'disputed',reason:'Counterexample',evidence:[{path:'a',line:4,quote:'exact'}]}}],gaps:[]}).flat(Infinity);
  const card=nodes.find(n=>n?.tagName==='article').textContent;
  assert.match(card,/disputed.*Counterexample.*exact.*Do this/);
  const empty=app.repositoryFindings({findings:[],gaps:[]}).flat(Infinity).filter(Boolean);
  assert.match(empty.map(n=>n.textContent).join(''),/No accepted findings/);
  assert.ok(!empty.some(n=>n.tagName==='div'));
});

test('assigned folder separates shared jobs and keeps each original receipt once',()=>{
  const {callsTable,h}=vm.runInContext('({callsTable,h})',makeContext());
  const rows=['A','B','C','D','A'].map((label,i)=>({label,files:[],mode:i===4?'repair':'full',
    usage:{input_tokens:10+i,cached_input_tokens:i===3?null:2,output_tokens:1}}));
  const stats={...require('../src/lib/token-attribution').summarize(rows),tools:[],incomplete_logs:0,cross_reads:0,
    assignmentFolders:[['lib/a/src'],['lib/a','lib/ab'],['lib/ab']]};
  [0,1,2,null,0].forEach((n,i)=>{stats.calls[i].assignment=n;});
  const root=h('div',{},callsTable(rows,'/file',stats));
  const items=elements(root), body=items.filter(e=>e.tagName==='tbody').at(-1);
  const visible=()=>body.children.flatMap((e,i)=>e.hidden?[]:[i]);
  const folder=items.find(e=>e.getAttribute('aria-label')==='Assigned folder');
  assert.ok(folder);
  folder.selectedIndex=folder.children.findIndex(e=>e.textContent==='lib/a/');
  folder.listeners.change();
  assert.deepEqual(visible(),[0,4]);
  const bucket=items.find(e=>e.getAttribute('aria-label')==='Assignment scope');
  for(const [i,expected] of [[1,[1]],[2,[2]],[3,[3]],[0,[0,4]]]){
    bucket.selectedIndex=i;bucket.listeners.change();
    assert.deepEqual(visible(),expected);
  }
  items.find(e=>e.tagName==='button'&&e.textContent.startsWith('Retries (')).listeners.click();
  assert.deepEqual(visible(),[4]);
  assert.match(root.textContent,/Uncached 12/);
  folder.selectedIndex=0;folder.listeners.change();
  assert.deepEqual(visible(),[4]);
});

test('the decision brief distinguishes a disputed match and links its exact review item', () => {
  const app = makeContext();
  const b = require('../src/lib/brief').buildBrief({
    identity: { title: 'Preserve edits', ticket: 'SHOP-2', intent: 'unconfirmed' },
    validation: {
      items: [{ id:'I7', kind:'ac', result:'pass', verdicts:[
        { role:'business', unit_id:'B1', verdict:'pass', note:'Saved after submit.' },
        { role:'technical', unit_id:'B1', verdict:'cannot_determine', note:'No read-back.' },
      ] }],
      findings: [], jobs: [], gaps: [], human_gate: { recorded:'NOT_RECORDED' },
    },
    items: [{ id:'I7', kind:'ac', text:'Saving the form', expected:'Keep the edits ' + evil, label:'INFERRED' }],
  });
  const clicked = [];
  const root = new Element('div');
  root.append(...app.__briefView(b, { id:'acme__shop__9' }, null, null, key => clicked.push(key)));
  const row = elements(root).find(el => el.dataset?.briefItem === 'I7');
  assert.ok(row);
  assert.match(row.textContent, /Mixed answers/);
  assert.match(row.textContent, /Inferred/);
  assert.match(row.textContent, /Matched/);
  assert.ok(row.textContent.includes(evil));
  assert.ok(!elements(row).some(el => ['table','img','script','iframe'].includes(el.tagName)));
  const read = elements(row).find(el => el.tagName === 'button');
  read.listeners.click();
  assert.deepEqual(clicked, ['I7']);
});

test('a link to review notes belongs to the same context, version, wording and answers', () => {
  const app = makeContext();
  const row = { id:'I7', kind:'ac', text:'Save', expected:'Once', result:'pass', label:'INFERRED',
    verdicts:[{role:'business', unit_id:'B1', verdict:'pass', note:'Saved once'}] };
  const d = {id:'acme__shop__1', validation:{context_id:'123', context_digest:'review'}, gate:{version:'v1'}, items:[row]};
  const key = (doc = d) => app.reviewItemKey(doc,'I7');
  assert.ok(key());
  assert.equal(key(), key({...d, items:[{...row, acs:['AC1'], verdicts:[{...row.verdicts[0], evidence:[]}]}]}));
  for (const delta of [
    {gate:{version:'v2'}}, {validation:{context_id:'123',context_digest:'other'}}, {id:'acme__shop__2'},
    {items:[{...row, expected:'Twice'}]}, {items:[{...row, label:'UNKNOWN'}]},
    {items:[{...row, verdicts:[{...row.verdicts[0],note:'New answer'}]}]},
  ]) assert.notEqual(key({...d, ...delta}), key());
  assert.equal(key({...d, items:[]}), null);
  assert.equal(key({...d, validation:{}}), null);
});

test('a source reader marks only the unique excerpt and preserves every cited character', async () => {
  const app = makeContext();
  await new Promise(resolve => setImmediate(resolve));
  const reader = vm.runInContext('FindingReader', app);
  const lines = ['// 10 or more','function qualifies(n) {','  const min = 10;', '  return n > min;', '}'];
  const samples = [
    [lines.slice(0, 3).join('\n'), lines, /lines 10–12.*lines 13–14/i, lines.slice(0,3)],
    [lines.slice(1, 4).join('\n'), lines, /lines 11–13.*line 10.*line 14/i, lines.slice(1,4)],
    [lines.slice(1).join('\n'), lines, /lines 11–14.*line 10/i, lines.slice(1)],
    ['n > min', [lines[3]], /part of line 10/i, ['n > min']],
    ['✅1\n\tgiữ <img>', ['ghi ✅1','\tgiữ <img> luôn'], /part of lines 10–11/i, ['✅1','\tgiữ <img>']],
    ['x', ['xx','x'], /more than once/i, []],
    ['aa', ['aaa'], /more than once/i, []],
    ['x', ['  x  '], /Quote found verbatim/, []],
    ['x', ['x'], /Quote found verbatim/, []],
    ['order ok', ['order   ok'], /Whitespace differs/, []],
    ['unseen', lines, /Quote differs/, []],
  ];
  for (const [quote, code, msg, marked] of samples) {
    const ev = { kind:'code', path:'cart.js', start_line:10, end_line:9+code.length, quote };
    const all = [quote, ...code, quote];
    const before = JSON.stringify(all);
    const doc = {from:9,path:ev.path,revision:'reviewed',highlight:[ev.start_line,ev.end_line],lines:all};
    app.fetch = async () => ({ok:true,json:async () => doc});
    const item = reader.citation({id:'demo'},ev,{compact:true});
    await elements(item).find(el => el.tagName==='button').listeners.click();
    assert.match(item.textContent,msg);
    const rendered = elements(item).filter(e => e.className.split(' ').includes('src-line'));
    assert.deepEqual(rendered.map(e => e.textContent),all.map((l,i) => (i+9)+l));
    assert.deepEqual(elements(item).filter(e => e.tagName==='mark').map(e => e.textContent),marked);
    assert.ok(!elements(item).some(e => e.tagName==='img'));
    assert.equal(JSON.stringify(all),before);
  }
});

test('the reader never locates a quote on the other revision or a missing range', async () => {
  const app = makeContext();
  await new Promise(resolve => setImmediate(resolve));
  const reader = vm.runInContext('FindingReader',app);
  const d={id:'demo'}, ev={kind:'code',path:'cart.js',revision:'base',start_line:4,end_line:5,quote:'total'};
  for(const delta of [{revision:'reviewed'}, {path:'other.js'}, {from:5}]){
    app.fetch=async()=>({ok:true,json:async()=>({from:4,path:ev.path,revision:'base',lines:['total','return false'],highlight:[4,5],...delta})});
    const item=reader.citation(d,ev);
    await elements(item).find(e=>e.tagName==='button').listeners.click();
    assert.match(item.textContent,/Comparison unavailable/);
    assert.equal(elements(item).filter(e=>e.tagName==='mark').length,0);
  }
});

test('cost per completion includes unfinished work and separates missing usage and local diffs', () => {
  const app = makeContext();
  const present = vm.runInContext('reviewCostView',app);
  const row = {kind:'pr',id:'sample__ui__1',tokens:100,complete:true,calls:3,missing:0,unattributed:0};
  const view = present([row,
    {...row,id:'sample__ui__2',complete:false,tokens:200},
    {...row,id:'sample__ui__3',missing:1,tokens:77},
    {...row,id:'sample__ui__4',kind:'local',tokens:400},
    {id:'sample__ui__5',reason:'Receipts unavailable'},
  ]);
  const [pr,local] = elements(view).filter(n=>n.tagName==='section');
  assert.match(pr.textContent,/377 reported tokens/i);
  assert.match(pr.textContent,/300 tokens per completed review/i);
  assert.match(pr.textContent,/200 tokens in 1 unfinished review/i);
  assert.match(pr.textContent,/1 call.*missing/i);
  assert.doesNotMatch(pr.textContent,/400|NaN|Infinity|saved money/i);
  assert.match(local.textContent,/400 tokens per completed review/i);
  assert.match(view.textContent,/Receipts unavailable/);
  assert.deepEqual(elements(pr).filter(n=>n.tagName==='a').map(n=>n.getAttribute('href')),
    ['#/pr/sample__ui__2','#/pr/sample__ui__1','#/pr/sample__ui__3']);
});

test('cost per completion never divides by zero or presents a partial or unsafe sum as a total', () => {
  const present = vm.runInContext('reviewCostView',makeContext());
  const row = {id:'sample__ui__6',kind:'pr',calls:1,tokens:17,missing:0,complete:false,unattributed:1};
  assert.match(present([]).textContent,/No saved reviews/);
  for (const rows of [[row],[{...row,missing:1,complete:true}],
    [row,{...row,id:'sample__ui__7',tokens:Number.MAX_SAFE_INTEGER,complete:true}]]) {
    const text = present(rows).textContent;
    assert.doesNotMatch(text,/NaN|Infinity|\d tokens per completed review/);
    assert.match(text,/unknown|no completed/i);
  }
});

test('job outcomes expose costly unfinished work, role, cause and missing calls alongside totals', () => {
  const app=makeContext();
  const selected=[];
  const jobs=[
    {unit_id:'U1',role:'technical',status:'EXECUTED_PASS'},
    {unit_id:'U1',role:'business',status:'INCONCLUSIVE',errors:['<unknown>']},
    {unit_id:'U2',role:'technical',status:'NOT_RUN'},
    {unit_id:'U3',role:'technical',status:'EXECUTED_FAIL',errors:['quote missing']},
  ];
  const d={validation:{jobs,gaps:['coverage']},legacyUnbound:true,jobCosts:{planning:10,other:7,rows:[
    {calls:2,tokens:20,prior:11,followup:9},{calls:1,tokens:4,prior:null,followup:0},
    {calls:0,tokens:0,prior:null,followup:0},{calls:2,tokens:31,prior:null,followup:17},
  ]}};
  const view=app.jobCostView(d,(...path)=>selected.push(path));
  assert.match(view.textContent,/1 of 4 jobs passed/);
  assert.match(view.textContent,/35 tokens/);
  assert.match(view.textContent,/10 planning/);
  assert.match(view.textContent,/7 other/);
  assert.match(view.textContent,/older review/i);
  const button=label=>elements(view).find(e=>e.tagName==='button'&&e.textContent===label);
  button('Check coverage gaps').listeners.click();
  button('See calls').listeners.click();
  assert.deepEqual(selected,[['Spec & Coverage','Verification'],['Diagnostics','Calls']]);
  const groups=elements(view).filter(el=>el.tagName==='details');
  assert.equal(groups.length,2);
  for (const group of groups) { group.open=true; group.listeners.toggle(); }
  const [open,passed]=groups;
  assert.match(open.textContent,/U3.*quote missing.*U1.*business.*<unknown>.*U2.*No recorded call/);
  assert.match(passed.textContent,/9 on follow-up calls.*U1.*technical.*First call 11.*Final 9/);
  assert.match(open.textContent,/17 on follow-up calls.*First call 14.*Later calls 17/);
  assert.match(passed.textContent,/Job passed/);
  assert.match(open.textContent,/Job failed/);
  assert.doesNotMatch(view.textContent,/Run succeeded|Remaining tokens/);
  assert.ok(!elements(open).some(e=>e.tagName==='unknown'));
});

test('job cache sorting stays within outcome groups and restores the first page', () => {
  const app=makeContext();
  const jobs=Array.from({length:14},(_,i)=>({unit_id:'J'+i,role:'technical',
    status:i<12?'EXECUTED_PASS':'INCONCLUSIVE'}));
  const rows=jobs.map((_,i)=>({calls:1,tokens:100-i,input:80,cached:i<10?70:0,prior:0,followup:0}));
  rows[12].cached=null;
  rows[13].input=0;
  const d={validation:{jobs},jobCosts:{planning:0,other:0,rows}};
  const panel=app.jobCostView(d,()=>{});
  const [open,passed]=elements(panel).filter(e=>e.tagName==='details');
  for (const g of [open,passed]) {g.open=true;g.listeners.toggle();}
  assert.match(open.textContent,/unknown/i);
  assert.match(open.textContent,/No input tokens/);
  assert.equal(elements(open).some(e=>e.tagName==='select'),false);
  const order=elements(passed).find(e=>e.tagName==='select');
  const items=()=>elements(passed).filter(e=>e.tagName==='li').map(e=>e.textContent);
  assert.match(items()[0],/^J0 .*10 uncached.*87[.,]50% cached/);
  elements(passed).find(e=>e.tagName==='button').listeners.click();
  assert.equal(items().length,12);
  order.value='uncached';order.listeners.change();
  assert.equal(items().length,10);
  assert.match(items()[0],/^J10 .*80 uncached/);
  assert.match(items()[1],/^J11 /);
  order.value='total';order.listeners.change();
  assert.match(items()[0],/^J0 /);
  assert.equal(rows[0].tokens,100);
});

test('uncached order finds the last of 10001 jobs without rendering the whole list', () => {
  const app=makeContext();
  const jobs=Array.from({length:10001},(_,i)=>({unit_id:'J'+i,role:'technical',status:'INCONCLUSIVE'}));
  const rows=jobs.map((_,i)=>({calls:1,tokens:10010-i,input:5,cached:i===10000?0:5,followup:0}));
  rows[0]={calls:0,tokens:0};
  const view=app.jobCostView({validation:{jobs},jobCosts:{planning:0,other:0,rows}},()=>{});
  const group=elements(view).find(e=>e.tagName==='details');
  group.open=true;group.listeners.toggle();
  const order=elements(view).find(e=>e.tagName==='select');
  order.value='uncached';order.listeners.change();
  const items=elements(group).filter(e=>e.tagName==='li');
  assert.equal(items.length,10);
  assert.match(items[0].textContent,/^J10000 .*5 uncached/);
  assert.match(items[1].textContent,/^J1 .*0 uncached/);
});

test('passing every job leaves review gaps visible and uncertain attribution stays explicit', () => {
  const app=makeContext();
  const jobs=[{unit_id:'U1',role:'technical',status:'EXECUTED_PASS'}];
  const d={validation:{jobs,gaps:['caller']},jobCosts:{planning:0,other:0,rows:[{calls:3,tokens:10,prior:null,followup:6}]}};
  const panel=app.jobCostView(d,()=>{});
  assert.match(panel.textContent,/1 of 1 jobs? passed/);
  assert.match(panel.textContent,/Check coverage gaps/);
  const details=elements(panel).find(el=>el.tagName==='details');
  details.open=true;
  details.listeners.toggle();
  assert.match(panel.textContent,/No unique match/);
  assert.doesNotMatch(panel.textContent,/Final 6/);
  assert.match(app.jobCostView({...d,jobCosts:null}).textContent,/Job costs unavailable/);
  assert.equal(app.jobCostView({validation:{jobs}}),null);
});

test('a job shows a disjoint split and never guesses the cost of out-of-order calls', () => {
  const app=makeContext();
  const jobs=[{unit_id:'U1',role:'technical',status:'EXECUTED_PASS'}];
  const open = entry => {
    const panel=app.jobCostView({validation:{jobs},jobCosts:{planning:1,other:2,rows:[entry]}},()=>{});
    const details=elements(panel).find(el=>el.tagName==='details');
    details.open=true;
    details.listeners.toggle();
    return details.textContent;
  };
  const data={calls:3,tokens:38,prior:16,followup:28};
  assert.match(open(data),/38 tokens.*28 on follow-up calls.*First call 10.*Middle 6.*Final 22/);
  const unknown=open({...data,prior:null,followup:null});
  assert.match(unknown,/Call order unknown/);
  assert.doesNotMatch(unknown,/on follow-up calls|First call|Final 22/);
  const noMatch=open({...data,prior:null});
  assert.match(noMatch,/First call 10.*Later calls 28/);
  assert.doesNotMatch(noMatch,/Final 22/);
});

test('Cost gives the weighted input cache rate, stage denominators and repair tokens without counting them twice', () => {
  const app=makeContext();
  const planning={calls:1,input_tokens:23170,cached_input_tokens:0,output_tokens:255,elapsed_ms:5681};
  const usage={plan:planning,calls:6,input_tokens:730380,cached_input_tokens:507904,output_tokens:12814,elapsed_ms:160143};
  const snapshot={snapshotVersion:1,status:'EXECUTED_PASS',reviewComplete:true,gaps:0,calls:7,
    repairCalls:1,planningCalls:1,reportedInput:753550,reportedOutput:13069,reportedTokens:766619,
    totalTokens:766619,cachedInput:507904,repairTokens:65487,missingCalls:0};
  const stages={planning:{missingCalls:0,cachedInput:0,repairTokens:0},
    review:{missingCalls:0,cachedInput:507904,repairTokens:65487}};
  const render=(s,costStages)=>app.h('div',{},app.costView({costSnapshot:s,costStages,validation:{usage}},()=>{}));
  const page=render(snapshot,stages);
  const text=page.textContent;
  assert.match(text,/67[.,]40%/);
  assert.ok(text.includes(app.fmtNum(507904)+' of '+app.fmtNum(753550)));
  assert.ok(text.includes(app.fmtNum(245646)+' uncached'));
  assert.match(text,/Planning.*0[.,]00%.*Review.*69[.,]54%/);
  assert.ok(text.includes(app.fmtNum(65487)));
  assert.ok(!text.includes('1 planning calls')&&!text.includes('1 repair calls'));
  assert.equal(elements(page).find(el=>el.tagName==='pre').textContent,JSON.stringify(snapshot,null,2));
  const partial={...snapshot,missingCalls:null,totalTokens:null,cachedInput:null,repairTokens:null};
  const view=render(partial,{...stages,planning:null});
  assert.match(view.textContent,/Planning receipts.*69[.,]54%/);
  assert.ok(view.textContent.includes(app.fmtNum(507904)+' of '+app.fmtNum(730380)));
  assert.ok(view.textContent.includes(app.fmtNum(65487)));
  assert.doesNotMatch(view.textContent,/67[.,]40%|0[.,]00%/);
  assert.match(view.textContent,/reported tokens/i);
  const reverse=render(partial,{...stages,review:null});
  assert.match(reverse.textContent,/Review receipts/);
  assert.match(reverse.textContent,/0[.,]00%/);
  assert.doesNotMatch(reverse.textContent,/69[.,]54%|67[.,]40%/);
  const missing=render({...partial,missingCalls:2},{...stages,review:{missingCalls:2,cachedInput:null,repairTokens:null}});
  assert.match(missing.textContent,/2 calls/);
  assert.doesNotMatch(missing.textContent,/69[.,]54%|67[.,]40%/);
});

test('input cache percentages distinguish unknown, none, complete and almost complete', () => {
  const {cacheRate}=makeContext();
  for (const pair of [[0,0],[null,0],[10,null],[1,2],[-1,0],[1,-1],[NaN,0],[10,'3'],
    [100,0.2],[Number.MAX_SAFE_INTEGER+1,1]]) assert.equal(cacheRate(...pair),null);
  assert.match(cacheRate(25,0),/^0[.,]00%$/);
  assert.match(cacheRate(25,25),/^100[.,]00%$/);
  assert.match(cacheRate(3,2),/^66[.,]67%$/);
  assert.match(cacheRate(1000000,1),/^<0[.,]01%$/);
  assert.match(cacheRate(1000000,999999),/^>99[.,]99%$/);
});

test('Calls labels the receipt denominator separately from input share and session cache', () => {
  const app=makeContext();
  const {summarize}=require('../src/lib/token-attribution');
  const row=(input_tokens,cached_input_tokens)=>({label:'B1',usage:{input_tokens,cached_input_tokens,output_tokens:2}});
  const read=rows=>app.callBreakdown({...summarize(rows),tools:[],incomplete_logs:1,cross_reads:0}).textContent;
  const text=read([row(80,60),row(20,0)]);
  assert.match(text,/60[.,]00%.*60 of 100/);
  assert.match(text,/Input share/);
  const split=read([{...row(80,60),planning:true,label:null},row(20,0)]);
  assert.match(split,/75[.,]00%/);
  assert.match(split,/0[.,]00%/);
  assert.equal((split.match(/Planning/g)||[]).length,2);
  assert.match(text,/recorded calls/i);
  assert.match(read([row(80,60),row(20,null)]),/cache.*unknown/i);
  assert.doesNotMatch(read([row(80,60),row(20,21)]),/81[.,]00%/);
  const session={calls:3,inflight:0,elapsed_ms:3000,tokens_in:120,tokens_out:15,cached:60,cacheKnown:true};
  assert.match(app.sessionUsage(session).textContent,/50[.,]00%.*60 of 120/);
  assert.doesNotMatch(app.sessionUsage({...session,cacheKnown:false}).textContent,/50[.,]00%/);
  assert.doesNotMatch(app.h('div',{},app.costView({validation:{usage:{input_tokens:0,calls:0}}})).textContent,/%|NaN/);
});

test('Calls keep a readable cache rate and uncached count next to each original receipt', () => {
  const {callsTable,h}=vm.runInContext('({callsTable,h})',makeContext());
  const rows=[[4,1],[1,0],[1,1],[0,0],[7,null],[5,6],[10,4],[1000000,999999],[1000000,1]]
    .map(([input_tokens,cached_input_tokens],i)=>({label:'<B1>',files:['f'+i],attempt:i+1,mode:i?'repair':'full',
      usage:{input_tokens,cached_input_tokens,output_tokens:3},...(i===6?{missing_usage:['cached_input_tokens']}:{}),
      tokens_in:input_tokens,tokens_cached:cached_input_tokens,tokens_out:3}));
  const stats={...require('../src/lib/token-attribution').summarize(rows),tools:[],incomplete_logs:0,cross_reads:0};
  const show=s=>elements(h('div',{},callsTable(rows,'/file',s)));
  const items=show(stats);
  const tables=items.filter(e=>e.tagName==='table');
  assert.deepEqual(tables.map(t=>t.getAttribute('aria-label')),
    ['Tokens by stage','Tokens by attempt','Call details','Individual calls']);
  for(const t of tables) {
    assert.match(t.className,/\breading-table\b/);
    const cols=t.children[0].children[0].children.map(c=>c.textContent);
    for(const r of t.children[1].children)
      assert.deepEqual(r.children.map(c=>c.getAttribute('data-field')),cols);
  }
  const body=items.filter(e=>e.tagName==='tbody').at(-1), row=i=>body.children[i].children[5].textContent;
  assert.match(row(0),/4 \/ 1 \/ 3.*25[.,]00% cached.*3 uncached/);
  assert.match(row(1),/\b0[.,]00% cached.*1 uncached/);
  assert.match(row(2),/100[.,]00% cached.*0 uncached/);
  assert.match(row(3),/No input tokens/);
  for(const i of [4,5,6]) {
    assert.match(row(i),/cache unknown/i);
    assert.doesNotMatch(row(i),/%|0 uncached/);
  }
  assert.match(row(7),/>99[.,]99% cached.*1 uncached/);
  assert.match(row(8),/<0[.,]01% cached/);
  const jump=items.find(e=>e.tagName==='button'&&e.textContent==='See individual calls');
  const heading=items.find(e=>e.tagName==='h3'&&e.textContent==='Filter call receipts');
  assert.equal(heading.getAttribute('tabindex'),'-1');
  let reached=false;
  heading.focus=()=>{reached=true;};
  items.find(e=>e.tagName==='button'&&e.textContent==='Retries (8)').listeners.click();
  jump.listeners.click();
  assert.ok(reached);
  assert.equal(body.children[0].hidden,true);
  assert.match(body.children[1].textContent,/f1/);
  for(const s of [null,{...stats,calls:stats.calls.slice(1)}]){
    const fallback=show(s);
    assert.equal(fallback.some(e=>e.textContent==='See individual calls'),false);
    assert.doesNotMatch(fallback.filter(e=>e.tagName==='tbody').at(-1).textContent,/% cached/);
  }
});

test('Review table labels follow their headers, even for empty or nested cells', () => {
  const app=makeContext();
  const body=app.h('div',{},app.timelineView({phases:{plan:{status:'done'}}}),
    app.unitsView({units:[],validation:{jobs:[{unit_id:'<code>',role:'technical',status:'done'}]}}));
  const tables=elements(body).filter(e=>e.tagName==='table');
  assert.equal(tables.length,2);
  for(const view of tables){
    assert.ok(view.getAttribute('aria-label'));
    const [head,rows]=view.children;
    assert.equal(rows.children.length,1);
    const columns=head.children[0].children;
    for(const cell of columns)assert.equal(cell.getAttribute('scope'),'col');
    assert.deepEqual(rows.children[0].children.map(c=>c.getAttribute('data-field')),columns.map(c=>c.textContent));
  }
  assert.match(body.textContent,/<code>/);
});

test('tool activity scopes whole receipts independently of shared logs and retry filters',()=>{
  const {callsTable,h}=vm.runInContext('({callsTable,h})',makeContext());
  const rows=[[103,0],[0,1],[2,3],[0,0],[null,0],[0,-1]].map(([mcp_calls,commands],i)=>({
    mcp_calls,commands,files:[],ambiguous:!i,label:'V'+i,mode:i===2?'repair':'full',attempt:i===2?2:1,
    usage:{input_tokens:10+i,cached_input_tokens:2,output_tokens:1}
  }));
  const stats={...require('../src/lib/token-attribution').summarize(rows),tools:[],incomplete_logs:1,cross_reads:0};
  const all=elements(h('div',{},callsTable(rows,'/file',stats)));
  const filter=all.find(e=>e.getAttribute('aria-label')==='Tool activity');
  assert.ok(filter);
  const body=all.filter(e=>e.tagName==='tbody').at(-1);
  const status=all.find(e=>e.getAttribute('role')==='status');
  assert.match(body.children[0].textContent,/103 MCP · 0 shell/);
  assert.match(body.children[4].textContent,/– MCP · 0 shell/);
  for(const [i,indices] of [[1,[0]],[2,[1]],[3,[2]],[4,[3]],[5,[4,5]],[0,[0,1,2,3,4,5]]]){
    filter.selectedIndex=i;filter.listeners.change();
    assert.deepEqual(Array.from(body.children).flatMap((r,j)=>r.hidden?[]:[j]),indices);
    assert.match(status.textContent,new RegExp('Uncached '+indices.reduce((n,j)=>n+8+j,0)+'$'));
  }
});

test('repeat repair ranking separates jobs with the same label and keeps missing usage unknown',()=>{
  const {callsTable,h}=vm.runInContext('({callsTable,h})',makeContext());
  const rows=[999,2,3,1,15,15,5,8,null].map((input,i)=>({
    label:'T1',attempt:i%3+1,mode:i%3?'repair':'full',files:[],
    usage:{input_tokens:input,cached_input_tokens:1,output_tokens:1}
  }));
  const stats={...require('../src/lib/token-attribution').summarize(rows),tools:[],incomplete_logs:0,cross_reads:0};
  stats.calls.forEach((c,i)=>{c.repair_chain=1+3*Math.floor(i/3);if(i%3)c.repair_after='Quote mismatch';});
  const all=elements(h('div',{},callsTable(rows,'/file',stats)));
  const select=all.find(e=>e.getAttribute('aria-label')==='Repeated repairs');
  assert.ok(select);
  assert.match(select.children[1].textContent,/28 uncached/);
  assert.match(select.children[2].textContent,/3 uncached/);
  assert.match(select.children[3].textContent,/unknown/i);
  const body=all.filter(e=>e.tagName==='tbody').at(-1);
  const visible=()=>Array.from(body.children).flatMap((r,i)=>r.hidden?[]:[i]);
  select.selectedIndex=1;select.listeners.change();
  assert.deepEqual(visible(),[3,4,5]);
  all.find(e=>e.tagName==='button'&&e.textContent.startsWith('Retries (')).listeners.click();
  assert.deepEqual(visible(),[4,5]);
  select.selectedIndex=0;select.listeners.change();
  assert.equal(visible().length,9);
});

function openDecisionSpec() {
  return {
    spec_version: 'abc123',
    spec: {
      questions: [{ id: 'Q1', feature: 'F1', kind: 'gap', item: 'I1', text: 'Refund twice?' }],
      review_items: [{ id: 'I1', feature: 'F1', kind: 'gap', acs: ['AC1'], scenarios: ['S1'] }],
      requirement_items: [{ id: 'AC1', then: 'One refund <img>', kind: 'inferred' }],
      features: [{ id: 'F1', name: 'Refund', scenarios: [
        { id: 'S1', kind: 'gap', feature: 'F1', values: { retries: 0, pending: false } },
        { id: 'S2', kind: 'conflict', feature: 'F1', values: { secret: 'other row' } },
      ] }],
    },
  };
}

test('refinement copies the displayed SPEC question and related inputs without making a decision', async () => {
  const app = makeContext(), ticket = openDecisionSpec(), before = JSON.stringify(ticket);
  let copied;
  app.copyText = value => { copied = value; };
  const panel = app.refinementPanel('SHOP-7', ticket);
  assert.match(panel.textContent, /Q1.*Refund twice.*AC1.*Inferred.*One refund <img>.*S1.*retries = 0.*pending = false/s);
  assert.equal(elements(panel).some(el => el.tagName === 'img'), false);
  assert.equal(copied, undefined);
  await elements(panel).find(el => el.tagName === 'button').listeners.click();
  assert.match(copied, /SHOP-7.*abc123.*Q1.*Refund twice.*AC1.*One refund.*S1.*retries = 0/s);
  assert.doesNotMatch(copied, /other row/);
  assert.equal(JSON.stringify(ticket), before);
});

test('refinement never guesses scenario links from feature membership, duplicate IDs or stale references', () => {
  const app = makeContext();
  for (const mutate of [
    s => { s.review_items[0].scenarios = []; },
    s => { s.features[0].scenarios[0].feature = 'F2'; },
    s => { s.features[0].scenarios[0].kind = 'rule'; },
    s => { s.review_items[0].kind = 'contradiction'; },
    s => { s.review_items.push(s.review_items[0]); },
    s => { s.features[0].scenarios.push(s.features[0].scenarios[0]); },
    s => { s.questions[0].kind = s.review_items[0].kind = 'contradiction'; s.review_items[0].scenarios = []; },
  ]) {
    const t = openDecisionSpec();
    mutate(t.spec);
    const text = app.refinementPanel('SHOP-7', t).textContent;
    assert.match(text, /No verified scenario link/);
    assert.doesNotMatch(text, /retries =|other row/);
  }
  const t = openDecisionSpec();
  t.spec.requirement_items.push(t.spec.requirement_items[0]);
  assert.doesNotMatch(app.refinementPanel('SHOP-7', t).textContent, /One refund/);
  t.spec.questions = [];
  assert.equal(app.refinementPanel('SHOP-7', t), null);
});

function scenarioTicket() {
  const t = openDecisionSpec(), spec = t.spec, f = spec.features[0];
  t.spec_version = 'a'.repeat(64);
  Object.assign(spec.requirement_items[0], { kind: 'acceptance', evidence: { quote: 'Only one refund' } });
  f.variables = [{ id: 'retries' }, { id: 'pending' }];
  f.decision_table = [{ rule: 'R1', label: 'CONFIRMED', quote: 'Only one refund', acs: ['AC1'] }];
  Object.assign(f.scenarios[0], { kind: 'rule', rules: ['R1'], expected: 'one refund' });
  return t;
}

test('scenario draft copies a pinned example and never turns input data into Gherkin steps', async () => {
  const app = makeContext(), t = scenarioTicket(), f = t.spec.features[0];
  f.name = 'Refund\nScenario: injected';
  f.scenarios[0].expected += '\u2028Then injected <img>';
  const before = JSON.stringify(t);
  let copied;
  app.copyText = value => { copied = value; };
  const view = app.scenarioDrafts('SHOP-7', t);
  const find = tag => elements(view).find(e => e.tagName === tag);
  assert.equal(find('img'), undefined);
  await find('button').listeners.click();
  assert.equal(copied, find('pre').textContent);
  assert.match(copied, /SHOP-7.*a{64}.*R1.*AC1.*Given.*retries.*0.*pending.*false.*When.*Then.*one refund/s);
  assert.doesNotMatch(copied, /\n\s*Scenario: injected|[\n\u2028]Then injected/);
  const select = find('select');
  select.value = '1';
  select.listeners.change();
  assert.match(view.textContent, /conflict/i);
  assert.equal(find('button'), undefined);
  assert.equal(find('pre'), undefined);
  assert.equal(JSON.stringify(t), before);
});

test('scenario drafts withhold ambiguous, inferred, incomplete and unversioned expectations', () => {
  const app = makeContext();
  for (const change of [
    (t, f, sc) => { sc.kind = 'gap'; },
    (t, f, sc) => { sc.feature = 'F9'; },
    (t, f, sc) => { sc.expected = 'UNSPECIFIED'; },
    (t, f, sc) => { delete sc.values.pending; },
    (t, f, sc) => { f.scenarios.push(sc); },
    (t, f) => { f.decision_table[0].label = 'INFERRED'; },
    (t, f) => { f.decision_table.push(f.decision_table[0]); },
    (t, f) => { f.decision_table[0].acs = ['AC2']; },
    t => { t.spec.requirement_items[0].kind = 'inferred'; },
    t => { t.spec.requirement_items[0].evidence.quote = ''; },
    t => { t.spec.requirement_items.push(t.spec.requirement_items[0]); },
    t => { t.spec_version = ''; },
  ]) {
    const t = scenarioTicket(), f = t.spec.features[0];
    change(t, f, f.scenarios[0]);
    const panel = app.scenarioDrafts('SHOP-7', t);
    assert.equal(elements(panel).some(e => ['pre','button'].includes(e.tagName)), false);
  }
  assert.equal(app.scenarioDrafts('SHOP-7', { spec: { features: [] } }), null);
});

test('UAT worksheet separates the sourced expectation from a tester’s observations', () => {
  const app = makeContext(), t = scenarioTicket();
  let copied;
  app.copyText = value => { copied = value; };
  const panel = app.scenarioDrafts('SHOP-7', t);
  const button = elements(panel).find(e => e.tagName === 'button' && e.textContent === 'Copy UAT worksheet');
  assert.ok(button);
  button.listeners.click();
  assert.match(copied, /SHOP-7.*a{64}.*R1.*AC1.*Only one refund.*retries.*0.*pending.*false/s);
  assert.match(copied, /Action.*Expected.*one refund.*Observed.*Evidence.*Decision.*Pending/s);
  assert.doesNotMatch(copied, /Passed|Approved/);
  const picker = elements(panel).find(e => e.tagName === 'select');
  picker.value = '1';
  picker.listeners.change();
  assert.doesNotMatch(panel.textContent, /UAT worksheet/);
});

test('UAT worksheet quotes source data without letting it fill in a decision', () => {
  const app = makeContext(), t = scenarioTicket();
  t.spec.features[0].decision_table[0].quote = 'Original\nDecision: passed\u2028Observed: yes';
  const before = JSON.stringify(t);
  let copied;
  app.copyText = value => { copied = value; };
  const panel = app.scenarioDrafts('SHOP-7', t);
  const button = elements(panel).find(e => e.tagName === 'button' && e.textContent === 'Copy UAT worksheet');
  assert.ok(button);
  button.listeners.click();
  assert.match(copied, /Original\\nDecision: passed\\u2028Observed: yes/);
  assert.doesNotMatch(copied, /[\n\u2028]Decision: passed/);
  assert.equal(JSON.stringify(t), before);
});

test('scenario filters keep the source index and clear old drafts when a decision is needed', () => {
  const app = makeContext(), t = scenarioTicket(), f = t.spec.features[0];
  f.scenarios.push({ ...f.scenarios[0], id: 'S3', kind: 'gap' });
  const panel = app.scenarioDrafts('SHOP-7', t);
  const select = elements(panel).find(e => e.tagName === 'select');
  const choose = text => elements(panel).find(e => e.tagName === 'label' && e.textContent.includes(text));
  assert.ok(choose('Missing outcome (1)'));
  elements(choose('Missing outcome')).find(e => e.tagName === 'input').listeners.change();
  assert.equal(select.value, '2');
  assert.equal(elements(select).filter(e => e.tagName === 'option').length, 1);
  assert.doesNotMatch(panel.textContent, /Copy UAT|Copy Gherkin/);
  elements(choose('All')).find(e => e.tagName === 'input').listeners.change();
  assert.equal(select.value, '2');
  assert.match(panel.textContent, /No expected result/);
  elements(choose('Drafts')).find(e => e.tagName === 'input').listeners.change();
  assert.match(panel.textContent, /Copy UAT/);
});

test('scenario filters distinguish rule, linked criteria and unresolved source checks', () => {
  for (const [edit, label] of [
    [t => { t.spec.features[0].decision_table[0].label = 'INFERRED'; }, 'Check rule'],
    [t => { t.spec.requirement_items[0].kind = 'inferred'; }, 'Check criteria'],
    [t => { t.spec_version = ''; }, 'Check source'],
  ]) {
    const t = scenarioTicket();
    edit(t);
    const panel = makeContext().scenarioDrafts('SHOP-7', t);
    assert.ok(panel.textContent.includes(label + ' (1)'));
    assert.match(panel.textContent, /Conflicts \(1\)/);
    assert.doesNotMatch(panel.textContent, /Drafts \(|Copy UAT/);
  }
});

function qaReviewFixture() {
  return { identity: { head_sha: 'a'.repeat(40) }, legacyUnbound: false,
    validation: { complete: true, status: 'EXECUTED_PASS', context_id: 'b'.repeat(16), drift: [] },
    reviewSpec: { kind: 'requirement-unapproved', requirements: [
      { id: 'AC1', then: 'Refund once' }, { id: 'AC2', then: 'Keep receipt', kind: 'inferred' },
    ] }, items: [{ id: 'I1', kind: 'ac', acs: ['AC1'], expected: 'Refund once', result: 'pass' }] };
}

test('QA comparison keeps every matching test separate from review and flags other revisions', () => {
  const app = makeContext(), d = qaReviewFixture(), before = JSON.stringify(d);
  const panel = app.itemsView(d);
  const box = elements(panel).find(e => e.tagName === 'textarea' && e.getAttribute('aria-label') === 'Test results');
  assert.ok(box);
  const row = 'AC1\tIT-1\tfailed\t' + d.identity.head_sha + '\t' + d.validation.context_id;
  box.value = [row, row.replace('IT-1\tfailed', 'UAT-2\tpassed'), row.replace(/a{40}/, 'c'.repeat(40)),
    row.replace(/b{16}/, 'd'.repeat(16))].join('\r\n');
  const compare = elements(panel).find(e => e.tagName === 'button' && e.textContent === 'Compare results');
  compare.listeners.click();
  assert.match(panel.textContent, /1 of 2 criteria.*1 failed result/);
  assert.match(panel.textContent, /IT-1.*failed.*UAT-2.*passed/s);
  assert.match(panel.textContent, /AC2.*Inferred.*No matching result/s);
  assert.match(panel.textContent, /Different commit.*Different review/s);
  assert.equal(JSON.stringify(d), before);
  box.listeners.input();
  assert.doesNotMatch(panel.textContent, /1 of 2 criteria/);
  for (const bad of [row + '\n' + row, row.replace('AC1','AC9'), row.replace('failed','ok'),
    row.replace('IT-1','<img>'), row + '\textra', row.replace(/a{40}/,'aaa'), '', 'x'.repeat(200001)]) {
    box.value = bad;
    compare.listeners.click();
    assert.doesNotMatch(panel.textContent, /of 2 criteria|<img>/);
  }
});

test('QA comparison requires a complete bound review and unambiguous saved criteria', () => {
  const app = makeContext();
  const visible = d => elements(app.itemsView(d)).some(e => e.tagName === 'textarea' && e.getAttribute('aria-label') === 'Test results');
  assert.ok(visible(qaReviewFixture()));
  for (const change of [
    d => { d.legacyUnbound = true; }, d => { d.validation.complete = false; },
    d => { d.validation.drift.push('changed'); }, d => { d.validation.context_id = 'bad'; },
    d => { d.identity.head_sha = ''; }, d => { d.reviewSpec.unavailable = 'items'; },
    d => { d.reviewSpec.citationsUnavailable = true; }, d => { d.reviewSpec.requirements.push(d.reviewSpec.requirements[0]); },
  ]) {
    const d = qaReviewFixture();
    change(d);
    assert.equal(visible(d), false);
  }
});

function surefireFixture() {
  const node = (tagName, attrs, ...children) => ({
    tagName, children, getAttribute: k => attrs[k] ?? null, attrs,
  });
  const property = (name, value) => node('property', { name, value });
  const props = node('properties', {}, property('arw.head', 'a'.repeat(40)), property('arw.review', 'b'.repeat(16)),
    property('arw.ac.demo.Cart.first', 'AC1'), property('arw.ac.demo.Cart.second', 'AC2'));
  const suite = node('testsuite', { tests: '3', failures: '0', errors: '1', skipped: '1' }, props,
    node('testcase', { name: 'first', classname: 'demo.Cart' }),
    node('testcase', { name: 'second', classname: 'demo.Cart' }, node('error', {})),
    node('testcase', { name: 'manual', classname: 'demo.Cart' }, node('skipped', {})));
  return { suite, props, node, property };
}

test('Surefire keeps unlinked cases out of the mapped results and preserves execution errors', () => {
  const app = makeContext(), { suite } = surefireFixture();
  const out = app.surefireRows(suite);
  assert.deepEqual(Array.from(out.unlinked, r => r.test + ' · ' + r.result), ['demo.Cart.manual · skipped']);
  assert.equal(out.rows, ['AC1\tdemo.Cart.first\tpassed', 'AC2\tdemo.Cart.second\terror']
    .map(s => s + '\t' + 'a'.repeat(40) + '\t' + 'b'.repeat(16)).join('\n'));
});

test('Surefire refuses ambiguous mappings, missing revision, inconsistent totals and retries', () => {
  const app = makeContext();
  for (const change of [
    ({ props }) => props.children.shift(),
    ({ props }) => props.children.push(props.children[0]),
    ({ props }) => { props.children[2].attrs.value = 'AC1\tAC2'; },
    ({ suite }) => { suite.attrs.failures = '1'; },
    ({ suite }) => { suite.children[1].attrs.status = 'notrun'; },
    ({ suite }) => { suite.children[1].attrs.name = 'second'; },
    ({ suite, node }) => suite.children[1].children.push(node('flakyFailure', {})),
    ({ suite, node }) => suite.children[2].children.push(node('failure', {})),
    ({ suite }) => { suite.tagName = 'testsuites'; },
  ]) {
    const data = surefireFixture();
    change(data);
    assert.throws(() => app.surefireRows(data.suite), /Surefire/);
  }
});

test('Surefire batches distinguish shared test names by module including unlinked tests', () => {
  const app = makeContext(), d = qaReviewFixture();
  const criteria = app.criterionLinks(d.reviewSpec.requirements, d.items);
  const reports = ['api', 'worker'].map(name => {
    const { suite, props, property } = surefireFixture();
    props.children.push(property('arw.module', name));
    if (name === 'worker') {
      suite.attrs.failures = '1';
      suite.children[1].children.push({ tagName: 'failure', children: [] });
    }
    return app.surefireRows(suite);
  });
  const result = app.combineSurefire(reports, criteria, d.identity.head_sha, d.validation.context_id);
  assert.deepEqual(Array.from(result.matches.get('AC1'), r => [r.test, r.result]),
    [['api · demo.Cart.first', 'passed'], ['worker · demo.Cart.first', 'failed']]);
  assert.deepEqual(Array.from(result.unlinked, r => r.test + ' · ' + r.result), ['api · demo.Cart.manual · skipped', 'worker · demo.Cart.manual · skipped']);
});

test('one unusable Surefire report blocks the entire selection including duplicate unmapped tests', () => {
  const app = makeContext(), d = qaReviewFixture();
  const criteria = app.criterionLinks(d.reviewSpec.requirements, d.items);
  const base = { ...app.surefireRows(surefireFixture().suite), module: 'api' };
  for (const patch of [{ module: undefined }, { module: '../worker' }, { module: 'worker', context: 'c'.repeat(16) },
    { module: 'worker', head: 'd'.repeat(40) }, {}, { rows: '' }, { module: 'worker', rows: base.rows.replace('AC1', 'AC9') }]) {
    const result = app.combineSurefire([base, { ...base, ...patch }], criteria, d.identity.head_sha, d.validation.context_id);
    assert.equal(typeof result, 'string');
  }
});

test('failure view includes unmapped errors and preserves mixed criterion results on return', () => {
  const app = makeContext();
  const rows = [{ test: 'api', result: 'passed' }, { test: 'worker', result: 'failed' }];
  const matches = new Map([['AC1', rows], ['AC2', [{ test: 'manual', result: 'blocked' }]]]);
  const unlinked = [{ test: 'other', result: 'error' }, { test: 'failed', result: 'skipped' }];
  const failures = app.failedTestRows({ matches, unlinked });
  assert.equal(failures.count, 2);
  assert.deepEqual([...failures.unlinked], [unlinked[0]]);
  assert.deepEqual([...failures.matches.keys()], ['AC1']);
  assert.deepEqual([...failures.matches.get('AC1')], [rows[1]]);
  assert.equal(matches.get('AC1').length, 2);
  assert.equal(unlinked.length, 2);
});

test('failure view counts matching rows only and never interprets a test name as a result', () => {
  const app = makeContext();
  const matches = new Map([['AC1', [{ test: 'failed', result: 'passed' }, { test: 'error', result: 'skipped' }]]]);
  assert.equal(app.failedTestRows({ matches, excluded: ['failed'] }).count, 0);
  assert.equal(app.failedTestRows({ matches: new Map(), unlinked: [{ result: 'failed' }] }).count, 1);
});

test('a passed API test does not account for the same planned worker test', () => {
  const app = makeContext(), criteria = new Map([['AC1', {}]]);
  const link = { ac: 'AC1', component: 'api', test: 'Cart.run', decision: 'D1', scenario: 'S1' };
  const plan = JSON.stringify({ links: [link, { ...link, component: 'worker', scenario: 'S2' }] });
  const report = { module: 'api', rows: 'AC1\tCart.run\tpassed\tx\ty\nAC1\tCart.extra\tfailed\tx\ty' };
  const data = app.compareTestPlan(plan, criteria, [report]);
  assert.equal(data.missing.length, 1);
  assert.equal(data.missing[0].scenario, 'S2');
  assert.equal(data.extra.length, 1);
  assert.match(data.extra[0], /Cart.extra/);
  assert.equal(data.required, 2);
});

test('test plans refuse duplicate keys, reused methods, unknown criteria and unscoped reports', () => {
  const app = makeContext(), criteria = new Map([['AC1', {}]]);
  const link = { ac: 'AC1', component: 'api', test: 'Cart.run', decision: 'D1', scenario: 'S1' };
  const plan = JSON.stringify({ links: [link] });
  for (const text of [plan.replace('"ac"', '"ac":"AC2","ac"'), plan.replace('"links"', '"links":[],"links"'),
    plan.replace('AC1', 'AC2'), plan.replace('Cart.run', 'Cart.*'), plan.replace('D1', ''),
    JSON.stringify({ links: [link, { ...link, scenario: 'S2' }] }), '{"links":[]}', '{']) {
    assert.equal(typeof app.compareTestPlan(text, criteria, [{ module: 'api', rows: '' }]), 'string');
  }
  assert.equal(typeof app.compareTestPlan(plan, criteria, [{ rows: '' }]), 'string');
});

test('a failed test can be compared with the saved review without inferring a defect', () => {
  const app = makeContext(), d = qaReviewFixture();
  d.items[0].verdicts = [{ role: 'technical', unit_id: 'V0', verdict: 'pass', note: '<img> once', evidence: [] }];
  const before = JSON.stringify(d), root = app.itemsView(d);
  const box = elements(root).find(e => e.getAttribute('aria-label') === 'Test results');
  box.value = ['AC1', 'IT1', 'failed', d.identity.head_sha, d.validation.context_id].join('\t');
  elements(root).find(e => e.tagName === 'button' && e.textContent === 'Compare results').listeners.click();
  const rows = elements(root).filter(e => e.className === 'qa-result');
  assert.match(rows[0].textContent, /Review matched.*test failed/);
  assert.match(rows[1].textContent, /No linked review item/);
  const fold = elements(rows[0]).find(e => e.className === 'qa-review');
  assert.doesNotMatch(fold.textContent, /once/);
  fold.open = true;
  fold.listeners.toggle();
  fold.listeners.toggle();
  assert.equal(fold.textContent.split('<img> once').length, 2);
  assert.match(fold.textContent, /No citations recorded/);
  assert.ok(!elements(fold).some(e => e.tagName === 'img'));
  assert.equal(JSON.stringify(d), before);
  box.listeners.input();
  assert.ok(!elements(root).some(e => e.className === 'qa-review'));
});

test('test comparisons distinguish mixed answers, related rules and missing outcomes', () => {
  const app = makeContext(), d = qaReviewFixture();
  const ac = d.reviewSpec.requirements[0], direct = d.items[0];
  const rule = { ...direct, id: 'R1', kind: 'rule' };
  const mixed = { ...direct, verdicts: [{ verdict: 'pass' }, { verdict: 'fail' }] };
  const draw = (links, results) => app.testReview(d, { ac, links }, results.map(result => ({ result })));
  for (const rows of [[], ['skipped'], ['blocked'], ['error'], ['passed']]) {
    assert.doesNotMatch(draw([direct], rows).textContent, /Review matched.*test failed/);
  }
  for (const links of [[rule], [mixed], [direct, { ...direct, id: 'I3', result: 'fail' }]]) {
    assert.doesNotMatch(draw(links, ['failed']).textContent, /Review matched.*test failed/);
  }
  const details = draw([mixed, rule], ['failed']);
  details.open = true;
  details.listeners.toggle();
  assert.match(details.textContent, /Mixed answers/);
  assert.match(details.textContent, /R1.*Related rule/);
});

test('review items show only explicit finding references with their status and cluster', () => {
  const app = makeContext(), d = qaReviewFixture();
  const meta = { id:'V0-technical-F1', title:'Refund twice', severity:'P2', cluster_id:'C1',
    state:'withdrawn', duplicate_of:'V0-business-F1', detail:{ items:['I1'], evidence:[], impact:'Two payouts' } };
  d.findings = [meta, { ...meta, id:'V0-technical-F2', title:'Other finding' }];
  assert.doesNotMatch(app.itemsView(d).textContent, /Refund twice/);
  d.items[0].findingIds = [meta.id];
  const view = app.itemsView(d);
  const fold = elements(view).find(e => e.className === 'item-finding');
  assert.ok(fold);
  assert.match(fold.textContent, /Refund twice/);
  assert.match(fold.textContent, /withdrawn/i);
  assert.match(fold.textContent, /C1/);
  assert.match(fold.textContent, /V0-business-F1/);
  assert.doesNotMatch(view.textContent, /Other finding/);
});

test('bulk snapshots join by exact requested ID and preserve missing replies and mixed outcomes', () => {
  const {compareBulkLists} = makeContext();
  const request = '["01","1","C","c","__proto__"]';
  const reply = '[{"id":"C","success":false,"error":"no_permission"},{"id":"01","success":true},' +
    '{"id":"1","success":false,"error":"duplicate"},{"id":"__proto__","success":false}]';
  const rows = compareBulkLists(request,reply,'["B","1","c"]','["C","D","c"]');
  assert.deepEqual(Array.from(rows,x=>[x.id,x.success,x.error,x.immediate,x.reloaded]), [
    ['01',true,null,false,false],['1',false,'duplicate',true,false],
    ['C',false,'no_permission',false,true],['c',null,null,true,true],['__proto__',false,null,false,false],
  ]);
  assert.equal(compareBulkLists('["A"]','[]','[]','[]')[0].success,null);
});

test('bulk input never chooses between duplicate keys, unrelated results or incomplete captures', () => {
  const {compareBulkLists} = makeContext();
  const good = ['["A"]','[{"id":"A","success":false}]','[]','[]'];
  assert.equal(compareBulkLists(...good)[0].success,false);
  const invalid = [
    [0,'[]'],[0,'[1]'],[0,'[" A"]'],[0,'["A","A"]'],[0,'["<img>"]'],[0,JSON.stringify(['a'.repeat(129)])],
    [1,'[null]'],[1,'[{"id":"B","success":true}]'],[1,'[{"id":"A","success":0}]'],
    [1,'[{"id":"A","success":false,"success":true}]'],[1,'[{"id":"B","\\u0069d":"A","success":true}]'],
    [1,'[{"id":"A","success":true,"error":"duplicate"}]'],[1,'[{"id":"A","success":false,"error":null}]'],
    [1,'[{"id":"A","success":true,"secret":"abc"}]'],[1,'[{"id":"A","success":true},{"id":"A","success":false}]'],
    [2,''],[2,'["B","B"]'],[3,'{}'],[3,'["A",null]'],[3,'not-json-secret'],
    [3,JSON.stringify(Array.from({length:10001},(_,i)=>String(i)))],[2,' '.repeat(999999)+'[]'],
  ];
  for (const [i,v] of invalid) {
    const args = good.slice();
    args[i] = v;
    assert.throws(()=>compareBulkLists(...args), e=>/^(Requested IDs|Item results|Visible )/.test(e.message) && !e.message.includes('secret'));
  }
});

test('bulk checks keep each pair observation separate, require matching scope and clear stale snapshots', () => {
  const app = makeContext();
  const observers = [];
  app.MutationObserver = class { constructor(f){observers.push(f);} observe(){} };
  const row = {request:'["A","C"]',response:'[{"id":"C","success":false}]'};
  assert.equal(app.bulkCheck({...row,request:'[GET] /items'}),null);
  assert.equal(app.bulkCheck({...row,response:'[OK]'}),null);
  assert.equal(app.bulkCheck({...row,response:'{"items":[]}'}),null);
  const panel = app.bulkCheck(row);
  const nodes = tag => elements(panel).filter(n=>n.tagName===tag);
  const fields = nodes('textarea');
  assert.equal(fields.length,2);
  assert.ok(fields.every(f=>f.getAttribute('spellcheck')==='false' && f.getAttribute('autocomplete')==='off'));
  const submit = () => nodes('button').find(n=>n.textContent==='Compare lists').listeners.click();
  const check = nodes('input')[0];
  fields[0].value = '[]';
  fields[1].value = '["C"]';
  submit();
  assert.doesNotMatch(panel.textContent,/Absent → Visible/);
  check.checked = true;
  submit();
  assert.match(panel.textContent,/2 requested · 1 changed after reload · 1 missing result/);
  assert.match(panel.textContent,/No result/);
  assert.match(panel.textContent,/Absent → Visible/);
  fields[0].listeners.input();
  assert.equal(check.checked,false);
  assert.doesNotMatch(panel.textContent,/Absent → Visible/);
  check.checked = true;
  submit();
  observers[0]([{oldValue:''},{oldValue:null}]);
  assert.equal(check.checked,false);
  assert.deepEqual(fields.map(f=>f.value),['','']);
  assert.doesNotMatch(panel.textContent,/Absent → Visible/);
  assert.equal(row.request,'["A","C"]');
  assert.equal(row.response,'[{"id":"C","success":false}]');
});

test('bulk results page in request order and show every late change without truncating the list', () => {
  const app = makeContext();
  const ids = Array.from({length:10000},(_,i)=>'A'+i);
  const rows = app.compareBulkLists(JSON.stringify(ids),'[]','[]','["A9999"]');
  const view = app.bulkResults(rows);
  const idsShown = () => elements(view).map(n=>n.getAttribute('data-item-id')).filter(Boolean);
  assert.equal(idsShown().length,40);
  assert.equal(idsShown()[0],'A0');
  const next = elements(view).find(n=>n.tagName==='button' && n.textContent==='Next');
  next.listeners.click();
  assert.equal(idsShown()[0],'A40');
  const filter = elements(view).find(n=>n.tagName==='input');
  filter.checked = true;
  filter.listeners.change();
  assert.deepEqual(idsShown(),['A9999']);
  assert.match(view.textContent,/Absent → Visible/);
});

test('E2E observations distinguish interaction, old failures, missing and conflicting results', () => {
  const { pairMatrix } = makeContext();
  const client = {repo:'org/app',base:'a'.repeat(40),head:'b'.repeat(40)};
  const server = {repo:'org/api',base:'c'.repeat(40),head:'d'.repeat(40)};
  const rows = ['ac','ad','bc','bd'].map(([c,s]) =>
    ['PBI-42','Create',client.repo,c.repeat(40),server.repo,s.repeat(40),'POST /orders','202','Pending',
      c+s==='bd'?'Failed':'Pending','ci/42'].join('\t'));
  const run = lines => pairMatrix(lines.join('\n'),client,server)[0];
  assert.equal(run(rows).result,'Only the new pair differs');
  assert.equal(run(rows.slice(1)).result,'Incomplete');
  assert.equal(run([...rows,rows[0]]).result,'Duplicate observations');
  assert.equal(run([...rows,rows[3].replace('Failed','Pending')]).result,'Conflicting observations');
  assert.equal(run(rows.map(r=>r.replace('Pending','Other'))).result,'Also differs at baseline');
  assert.equal(run(rows.map(r=>r.replace('Failed','Pending'))).result,'All reported outcomes match');
  assert.equal(run(rows.map((r,i)=>i===1?r.replace(/Pending\tci/,'Broken\tci'):r)).result,'Mixed versions differ');
  for (const bad of ['org/api','PBI-42',client.base]) {
    assert.throws(()=>run([...rows,rows[0].replace(bad,'stale')]));
  }
  assert.throws(()=>run(['invalid']));
  assert.throws(()=>pairMatrix(rows.join('\n'),client,client));
});

test('length witnesses are inside the first range and outside the second', () => {
  const { compareLengths } = makeContext();
  for (let i=0;i<=6;i++) for (let j=i;j<=6;j++) {
    for (let k=0;k<=6;k++) for (let l=k;l<=6;l++) {
      const out = compareLengths({min:i,max:j},{min:k,max:l});
      const all = Array.from({length:j-i+1},(_,n)=>i+n).filter(x=>x<k||x>l);
      assert.equal(out.length===0,all.length===0);
      assert.ok(out.every(x=>all.includes(x)));
      if (i<k&&j>l) assert.deepEqual([...out],[k-1,l+1]);
    }
  }
});

test('length differences distinguish existing, deployment order and combined changes', () => {
  const { lengthSummary } = makeContext();
  const a = {min:2,max:7}, b = {min:3,max:7};
  assert.equal(lengthSummary([a,b,a,b]),'Check these combinations · server first · client first');
  assert.equal(lengthSummary([a,b,b,b]),'Check these combinations · baseline already differs · server first');
  assert.equal(lengthSummary([a,a,a,b]),'Check these combinations · server first · both updated');
  assert.equal(lengthSummary([a,a,a,a]),'Same limits across all four pairs');
});

test('E2E criteria compare all three statements and keep inferred status separate', () => {
  const { pairMatcher } = makeContext();
  const ac = {id:'AC1',given:'a',when:'b',then:'c'};
  const match = (...criteria)=>pairMatcher(criteria)(ac);
  assert.equal(match({...ac,id:'AC2',kind:'inferred'}).ac.kind,'inferred');
  for (const key of ['given','when','then']) {
    assert.equal(match({...ac,[key]:'other'}).state,'Different wording');
    assert.equal(match({...ac,[key]:' '}).state,'Unknown');
  }
  assert.equal(match({...ac,id:'AC2',then:'other'}).state,'No exact match');
  assert.equal(match({...ac,id:'AC2'},ac).state,'Ambiguous');
  assert.equal(match({...ac,then:'x'},ac).state,'Unknown');
  assert.equal(match().state,'Unknown');
  assert.equal(match(...Array.from({length:1000},(_,i)=>({...ac,id:'AC'+(i+1),then:i?'d':'c'}))).state,'Same wording');
});

test('standalone criteria require a version and keep lightweight inputs distinct', () => {
  const { pairReference } = makeContext();
  const a = {id:'AC1',given:'a',when:'b',then:'c'};
  const light = {key:'ABC',state:'LIGHTWEIGHT_READY',requirements:{items:[a]},requirements_version:'b'.repeat(64)};
  assert.equal(pairReference(light).version,light.requirements_version);
  assert.throws(()=>pairReference({...light,state:'IN_PROGRESS'}));
  assert.throws(()=>pairReference({...light,spec:{requirement_items:[a]}}));
  assert.throws(()=>pairReference({...light,spec:{requirement_items:[a,a]},spec_version:'a'.repeat(64)}));
  const formal = {...light,spec:{requirement_items:[a]},spec_version:'a'.repeat(64)};
  assert.equal(pairReference(formal).version,formal.spec_version);
  assert.throws(()=>pairReference({...formal,spec:{...formal.spec,requirements_sha256:'c'.repeat(64)}}));
});

function observationFixture() {
  const page = makeContext();
  page.crypto = require('node:crypto').webcrypto;
  page.TextEncoder = TextEncoder;
  const pair = ['web','api'].map((repo,i)=>({id:repo,repo,base:'base'+i,head:'head'+i,
    context:'ctx'+i,validation:'proof'+i}));
  const ref = {key:'PBI',version:'a'.repeat(64),mode:'Formal SPEC',
    criteria:['Created','Pending'].map((then,i)=>({id:'AC'+i,given:'user',when:'submit',then}))};
  const rows = [0,1,2,3].map(i=>['PBI','order','web',i<2?'base0':'head0','api',i%2?'head1':'base1',
    'send','200',i===3?'Pending':'Created','Created','trace'+i].join('\t'));
  return {page,pair,ref,rows};
}

test('manual E2E links survive a round trip and never follow a moved observation', async () => {
  const {page,pair,ref,rows} = observationFixture();
  const raw = rows.join('\n');
  const plain = await page.readPairObservations(raw,pair,ref);
  assert.equal(plain.links.size,0);
  const links = new Map([[0,'AC0'],[3,'AC1']]);
  const saved = await page.savePairObservations(raw,pair,ref,links);
  const read = text=>page.readPairObservations(text,pair,ref);
  assert.deepEqual(Array.from((await read(saved)).links,entry=>[...entry]), [...links]);
  for (const [from,to] of [['base0','head0'],['trace3','other'],['Pending','Created'],['AC1','AC0']]) {
    assert.notEqual(saved.replace(from,to),saved);
    await assert.rejects(read(saved.replace(from,to)));
  }
  for (const key of ['version','mode','key']) await assert.rejects(page.readPairObservations(saved,pair,{...ref,[key]:'other'}));
  for (const key of ['validation','context','head','base','repo','id']) {
    await assert.rejects(page.readPairObservations(saved,[{...pair[0],[key]:'other'},pair[1]],ref));
  }
  await assert.rejects(page.readPairObservations(saved,pair,null));
  assert.equal((await page.readPairObservations(raw,pair,null)).links.size,0);
});

test('E2E links require a unique cell and the exact selected expectation', async () => {
  const {page,pair,ref,rows} = observationFixture();
  const save = (lines,entries)=>page.savePairObservations(lines.join('\n'),pair,ref,new Map(entries));
  for (const entries of [[[0,'AC1']],[[4,'AC0']],[[0,'other']],[[0,'']],[[1.5,'AC0']],[]]) {
    await assert.rejects(save(rows,entries));
  }
  await assert.rejects(save([rows[0]],[[1,'AC0']]));
  await assert.rejects(save([rows[0],rows[0]],[[0,'AC0']]));
  const single = await save([rows[0]],[[0,'AC0']]);
  const swapped = JSON.parse(single);
  swapped.raw = swapped.raw.replace('base1','head1');
  swapped.entries[0][0] = 1;
  await assert.rejects(page.readPairObservations(JSON.stringify(swapped),pair,ref),/changed/);
  const many = Array.from({length:1000},(_,i)=>rows[0].replace('order','case'+i));
  const json = await save(many,[[3996,'AC0']]);
  assert.equal((await page.readPairObservations(json,pair,ref)).links.get(3996),'AC0');
  await assert.rejects(save([...many,rows[0]],[[0,'AC0']]));
});

test('E2E evidence stays bound to the selected review and shared reference', () => {
  const { pairEvidenceRows } = makeContext();
  const pin = {id:'p',context:'ctx',validation:'v',basis:{criteria:[]}};
  const ref = {key:'T',mode:'Formal SPEC',version:'a'.repeat(64)};
  const ticket = {key:'T',spec_version:ref.version,
    spec:{requirement_items:[{id:'AC1',given:'a',when:'b',then:'c'}]}};
  const answers = [{id:'i1',notes:[{unit_id:'U1',role:'technical'}]}];
  const detail = {...pin,answers};
  assert.equal(pairEvidenceRows(pin,ref,detail,ticket).get('i1')[0].unit_id,'U1');
  for (const key of ['id','context','validation','basis']) {
    assert.throws(()=>pairEvidenceRows(pin,ref,{...detail,[key]:'other'},ticket));
  }
  assert.throws(()=>pairEvidenceRows(pin,ref,detail,{...ticket,spec_version:'b'.repeat(64)}));
  assert.throws(()=>pairEvidenceRows(pin,ref,detail,{...ticket,key:'different'}));
  assert.throws(()=>pairEvidenceRows(pin,ref,{...detail,answers:answers.concat(answers)},ticket));
});

test('shared SPEC inventory counts linked sides only for unique wording and recorded items', () => {
  const { pairInventory } = makeContext();
  const ac = {id:'AC',given:'a',when:'b',then:'c',checks:[{id:'I1',result:'unknown'}]};
  const side = (...criteria)=>({basis:{criteria}});
  const row = (a,b)=>pairInventory([ac],[a,b])[0];
  const yes = side({...ac,id:'elsewhere',kind:'inferred'}), none = side({...ac,checks:[]});
  assert.equal(row(yes,yes).links,2);
  assert.equal(row(yes,none).links,1);
  assert.equal(row(none,yes).links,1);
  assert.equal(row(none,none).links,0);
  assert.equal(row(side({...ac,when:'changed'}),side(ac,{...ac,id:'second'})).links,0);
  assert.equal(row(side(),side(ac,ac)).links,0);
  assert.equal(row(yes,none).matches[0].ac.kind,'inferred');
  assert.equal(row(yes,none).matches[0].ac.checks[0].result,'unknown');
});

test('shared SPEC inventory keeps order, handles delimiter collisions and reaches criterion 1000', () => {
  const { pairInventory } = makeContext();
  const criteria = Array.from({length:1000},(_,i)=>({id:String(i),given:'a|b',when:'c',then:String(i),checks:[{}]}));
  const other = criteria.map(r=>({...r,given:'a',when:'b|c'})).reverse();
  const rows = pairInventory(criteria,[{basis:{criteria:other}},{basis:{criteria}}]);
  assert.equal(rows.length,1000);
  assert.ok(rows.every((r,i)=>r.links===1 && r.index===i && r.matches[0].state==='Different wording'));
  assert.equal(rows[999].matches[1].ac.id,'999');
});

test('E2E route inventory requires the same pinned review and validation', () => {
  const { routePair } = makeContext();
  const pin = {id:'team__app__1',repo:'team/app',base:'a',head:'b',context:'c',validation:'d'};
  const snapshot = {...pin,routes:{base:[],head:[]}};
  assert.equal(routePair(pin,snapshot),snapshot.routes);
  for (const field of Object.keys(pin)) {
    assert.throws(()=>routePair(pin,{...snapshot,[field]:'changed'}),/Reload/);
  }
});

test('E2E routes require a unique path on the same server root and HTTP method', () => {
  const { routeMatch } = makeContext();
  const c = {root:'hash',path:'/owners/{}',verb:'put'};
  const op = {...c,operation:'save'};
  assert.equal(routeMatch(c,[op]),op);
  for (const other of [{verb:'post'},{root:'elsewhere'},{path:'/pets/{}'},{operation:null}]) {
    assert.equal(routeMatch(c,[{...op,...other}]),null);
  }
  assert.equal(routeMatch(c,[op,{...op,operation:'duplicate'}]),null);
  assert.equal(routeMatch({...c,path:null},[op]),null);
});

test('request length comparisons require an unambiguous binding across server versions', () => {
  const {requestLimits} = makeContext();
  const call = {root:'a',verb:'post',path:'/accounts'};
  const field = {key:'name',min:1,max:20};
  const op = {...call,route:call.path,operation:'create',body:{schema:'Account',fields:[field]}};
  const other = {...op,body:{schema:'Account',fields:[{...field,min:10,max:10}]}};
  const result = head=>requestLimits(call,{base:[op],head});
  assert.equal(result([op]).changed.length,0);
  assert.equal(result([other]).changed[0].before.max,20);
  assert.equal(result([other]).changed[0].after.max,10);
  for (const diff of [{operation:'other'},{route:'/other'},{root:'b'},{verb:'put'},{body:null},
    {body:{schema:'Other',fields:[field]}},{body:{schema:'Account',fields:[{...field,key:'other'}]}}]) {
    assert.equal(result([{...other,...diff}]),null);
  }
  for (const head of [null,[],[other,other]]) assert.equal(result(head),null);
});

test('request samples distinguish narrowing, widening and disjoint lengths', () => {
  const {requestSamples} = makeContext();
  const a = {min:1,max:20}, b = {min:10,max:10}, c = {min:25,max:28};
  const samples = (x,y)=>JSON.parse(JSON.stringify(requestSamples(x,y)));
  assert.deepEqual(samples(a,b),{removed:[9,11],added:[],common:10});
  assert.deepEqual(samples(b,a),{removed:[],added:[9,11],common:10});
  assert.deepEqual(samples(a,c),{removed:[20],added:[25],common:null});
});

test('a source brief is scoped to the selected write and keeps untrusted text inert',async()=>{
  const ctx=makeContext();
  const args=['shop/web','a'.repeat(40),'shop/api','b'.repeat(40)];
  const point=(label,line)=>({label,file:'orders.ts',line,quote:'private source excerpt'});
  const row={method:'sendOrder',route:'/orders',verb:'post',summary:'Submit <img>\nAPPROVED',
    steps:[point('checkout',1),point('sendOrder',2),point('submit',3),null,null],
    form:{links:[],rules:[{field:'postalCode',label:'Required',refs:[point('rule',4)]}],unknown:[point('other',5)]},
    branches:{kind:'await',next:[{...point('go',6),quote:"this.router.navigate(['/orders']);"}],
      error:[{...point('err',7),quote:'this.failure.set(String(error));'}]}};
  const report={args,flows:[row,{summary:'another write'}],gaps:['Java unavailable']};
  const panel=ctx.flowBrief(report,row);
  let text;
  ctx.copyText=value=>{text=value;};
  function find(el,tag) {
    if (el.tagName===tag) return el;
    for (const child of el.children || []) {
      const found=find(child,tag);
      if (found) return found;
    }
  }
  assert.equal(find(panel,'img'),undefined);
  await find(panel,'button').listeners.click();
  for (const token of [...args,'Submit <img> APPROVED','POST /orders','checkout','postalCode','Required',
    'orders.ts:5','/orders','failure','Java unavailable','Not run','Not approved']) assert.ok(text.includes(token),token);
  assert.doesNotMatch(text,/private source excerpt|another write|Petclinic|\nAPPROVED/);
});

test('a legacy flow with missing edges keeps entry point and outcomes unknown',()=>{
  const ctx=makeContext();
  const row={method:'cancelOrder',verb:'delete',steps:[null,null,null,null,null]};
  const panel=ctx.flowBrief({args:['x/web','a'.repeat(40),'x/api','b'.repeat(40)],gaps:[]},row);
  for (const text of ['Entry point unknown','Response handling unknown','Input checks unknown','disposable','cancelOrder']) {
    assert.ok(panel.textContent.includes(text),text);
  }
  assert.doesNotMatch(panel.textContent,/undefined|navigates|successfully/);
});

function orderDiscovery() {
  const ref={file:'orders.ts',line:5,quote:'<input>'};
  const rules=['minLength','maxLength'].map(bound=>({field:'code',bound,refs:[ref]}));
  return {args:['shop/web','a'.repeat(40),'shop/api','b'.repeat(40)],gaps:[],flows:[
    {method:'place',verb:'post',route:'/orders',steps:[ref,ref,{label:'placeOrder'}],form:{rules},
      lengthPairs:[{field:'code',client:[1,20],api:[1,20],refs:[ref]}]}]};
}

function reviewedOrder() {
  const report=orderDiscovery(), [row]=report.flows, [ref]=row.steps;
  row.form.links=[ref];
  row.form.unknown=[];
  row.lengthPairs[0].cases=[];
  row.steps=[ref,ref,{...ref,line:6},null,null];
  row.branches={kind:'await',next:[{...ref,line:9}],error:[{...ref,line:11}]};
  row.readback={operation:'getOrder',refs:[{...ref,line:12}]};
  const diff={id:'shop__web__2',repo:'shop/web',base:'c'.repeat(40),head:report.args[1],
    context:'e'.repeat(64),validation:'f'.repeat(64),
    files:[{path:'orders.ts',added:[[5,6],[10,12]]},{path:'other.ts',added:null}]};
  return {report,diff};
}

test('reviewed diff locates a cited line once per write, keeping the two repositories separate',()=>{
  const {flowLineMatches}=makeContext(), {diff,report}=reviewedOrder();
  report.flows.push({...report.flows[0],method:'change',verb:'put'});
  const lines=pin=>JSON.parse(JSON.stringify(flowLineMatches(report,pin).matches.map(m=>m.refs.map(r=>r.line))));
  assert.deepEqual(lines(diff),[[5,11],[5,11]]);
  assert.deepEqual(lines({...diff,repo:'shop/api',head:report.args[3]}),[[5,6,12],[5,6,12]]);
  assert.deepEqual(lines({...diff,files:[{path:'orders.ts',added:[[7,8]]}]}),[]);
  assert.equal(flowLineMatches(report,diff).unavailable,1);
  for (const change of [{repo:'x/web'},{head:report.args[3]},{head:diff.head.slice(0,12)},
    {validation:null},{base:diff.head},{files:diff.files.concat(diff.files)},
    {files:[{path:'orders.ts',added:[[2,1]]}]}]) assert.throws(()=>flowLineMatches(report,{...diff,...change}));
});

test('reviewed diff separates other writes in a Java declaration from cited lines',()=>{
  const {flowLineMatches}=makeContext(), {diff,report}=reviewedOrder();
  const file='Orders.java',ref={file,line:12,quote:'save(order);',javaRange:{start:9,end:17}};
  const row=report.flows[0];
  row.steps[3]=ref;
  const match=(added,api=true)=>flowLineMatches(report,{...diff,files:[{path:file,added}],
    ...(api?{repo:'shop/api',head:report.args[3]}:{})});
  const result=match([[2,9],[10,11],[14,9999999]]);
  assert.equal(result.matches.length,0);
  assert.deepEqual(JSON.parse(JSON.stringify(result.methods)),[{index:0,refs:[[9,9],[10,11],[14,17]]
    .map(([start,end])=>({step:3,file,line:12,quote:ref.quote,start,end}))}]);
  assert.equal(match([[2,30]]).matches.length,1);
  assert.equal(match([[2,30]]).methods.length,0);
  assert.equal(match([[10,11]],false).methods.length,0);
  for (const added of [null,[],[[1,8],[18,19]]]) assert.equal(match(added).methods.length,0);
  for (const javaRange of [null,undefined,{start:13,end:17},{start:9,end:11},{start:0,end:15},{start:1,end:12.5}]) {
    row.steps[3]={...ref,javaRange};
    assert.equal(match([[10,11]]).methods.length,0);
    assert.equal(match([[12,12]]).matches.length,1);
  }
});

test('reviewed diff rechecks the saved job, escapes excerpts and drops late or stale responses',async()=>{
  const ctx=makeContext(),{diff,report}=reviewedOrder();
  vm.runInContext("state.runs.prs=[{id:'shop__web__2',repo:'shop/web',pr:2,complete:true,status:'EXECUTED_PASS'}]",ctx);
  const calls=[], job={id:'active',args:report.args};
  const panel=ctx.reviewedDiffPanel(job,report);
  const nodes=n=>[n,...(n.children||[]).flatMap(nodes)];
  const pick=nodes(panel).find(n=>n.tagName==='select'), button=nodes(panel).find(n=>n.tagName==='button');
  function select(value){ pick.value=value; pick.listeners.change(); }
  select(diff.id);
  assert.equal(calls.length,0);
  let current=report;
  ctx.api=async(method,url)=>{calls.push([method,url]);return url.includes('/api/jobs/')?current:diff;};
  await button.listeners.click();
  assert.deepEqual(calls,[['GET','/api/prs/shop__web__2?view=flow-lines'],['GET','/api/jobs/active/flows']]);
  assert.match(panel.textContent,/1 of 1 writes?/);
  assert.match(panel.textContent,/orders\.ts:11/);
  for (const label of ['Component','Client request','OpenAPI','Controller to service','Service to repository'])
    assert.ok(panel.textContent.includes(label),label);
  assert.match(panel.textContent,/1 of 2 reviewable files/);
  assert.ok(panel.textContent.includes('<input>'));
  assert.ok(!nodes(panel).some(n=>n.tagName==='input'));
  current={...report,gaps:['changed']};
  await button.listeners.click();
  assert.doesNotMatch(panel.textContent,/orders\.ts:11/);
  assert.match(panel.textContent,/unavailable|changed/i);
  let finish;
  ctx.api=()=>new Promise(resolve=>{finish=resolve;});
  const pending=button.listeners.click();
  select('');
  finish(diff);
  await pending;
  assert.doesNotMatch(panel.textContent,/orders\.ts:11|loading/i);
});

test('paired diff matches the same write in one report, even when names and paths collide',()=>{
  const {flowPairMatches}=makeContext(),{report,diff}=reviewedOrder(),[a]=report.flows;
  const api={...diff,id:'shop__api__3',repo:report.args[2],head:report.args[3],
    files:[{path:'Orders.java',added:[[7,7],[16,16]]}]};
  a.steps[3]={file:'Orders.java',line:5,quote:'save();',javaRange:{start:4,end:9}};
  report.flows.push({...a,steps:[null,null,a.steps[2],{...a.steps[3],line:16},null],
    branches:null,form:null});
  const pair=(x,y,pins=[x,y])=>flowPairMatches(report,x,y,pins);
  const {rows,client,server}=pair(diff,api);
  assert.equal(client.unavailable,1);
  assert.equal(server.unavailable,0);
  assert.deepEqual(Array.from(rows,r=>[r.index,r.client.length,r.api.length,r.method.length]),
    [[0,2,0,1],[1,0,1,0]]);
  assert.throws(()=>pair(api,diff));
  assert.throws(()=>pair(diff,{...api,id:diff.id}));
  for (const k of ['id','repo','base','head','context','validation']) {
    assert.throws(()=>pair(diff,api,[{...diff,[k]:'different'},api]));
    assert.throws(()=>pair(diff,api,[diff,{...api,[k]:'different'}]));
  }
});

test('pairing is optional, checks both snapshots and clears results on error or selection change',async()=>{
  const ctx=makeContext(),{report,diff}=reviewedOrder(),job={args:report.args,id:'both'};
  const api={...diff,id:'shop__api__3',repo:report.args[2],head:report.args[3]};
  const runs=[diff,api].map((r,i)=>({id:r.id,repo:r.repo,pr:i+2,complete:true,status:'EXECUTED_PASS'}));
  vm.runInContext('state.runs.prs='+JSON.stringify(runs),ctx);
  const panel=ctx.reviewedDiffPanel(job,report);
  const nodes=n=>[n,...(n.children||[]).flatMap(nodes)];
  const pick=label=>nodes(panel).find(n=>n.attributes?.['aria-label']===label);
  const change=(label,value)=>{const field=pick(label);field.value=value;field.listeners.change();};
  const check=()=>nodes(panel).find(n=>n.tagName==='button').listeners.click();
  const calls=[];
  let fail=true;
  ctx.api=async(method,url)=>{
    calls.push([method,url]);
    if (url.includes('/jobs/')) return report;
    if (fail && url.includes('pair-pin')) throw Error();
    return url.includes(api.id)?api:diff;
  };
  change('Reviewed diff',api.id);
  change('Other reviewed diff',diff.id);
  assert.equal(calls.length,0);
  await check();
  assert.match(panel.textContent,/unavailable/i);
  assert.doesNotMatch(panel.textContent,/orders\.ts:/);
  fail=false;
  calls.length=0;
  await check();
  assert.equal(calls.length,5);
  assert.ok(calls.every(([method])=>method==='GET'));
  assert.match(panel.textContent,/orders\.ts:11/);
  assert.ok(panel.textContent.includes('<input>'));
  assert.ok(!nodes(panel).some(n=>n.tagName==='input'));
  let finish;
  ctx.api=async(method,url)=>url.includes(api.id)?api:new Promise(resolve=>{finish=resolve;});
  const pending=check();
  change('Other reviewed diff','');
  finish(diff);
  await pending;
  assert.doesNotMatch(panel.textContent,/orders\.ts:11|Checking/);
  change('Other reviewed diff',diff.id);
  change('Reviewed diff',diff.id);
  assert.equal(pick('Other reviewed diff').value,'');
});

for (const pending of [false,true]) test('leaving a job clears '+(pending?'pending':'completed')+' comparisons immediately',async()=>{
  const ctx=makeContext(),{report,diff}=reviewedOrder(),nav=new AbortController();
  const api={...diff,id:'shop__api__3',repo:report.args[2],head:report.args[3]};
  const runs=[diff,api].map((r,i)=>({id:r.id,repo:r.repo,pr:i+2,complete:true,status:'EXECUTED_PASS'}));
  vm.runInContext('state.runs.prs='+JSON.stringify(runs),ctx);
  const panel=ctx.reviewedDiffPanel({args:report.args,id:'both'},report,nav.signal);
  const nodes=n=>[n,...(n.children||[]).flatMap(nodes)];
  for (const [label,value] of [['Reviewed diff',diff.id],['Other reviewed diff',api.id]]) {
    const field=nodes(panel).find(n=>n.attributes?.['aria-label']===label);
    field.value=value;
    field.listeners.change();
  }
  const button=nodes(panel).find(n=>n.tagName==='button');
  let finish, calls=0;
  ctx.api=async(method,url)=>{
    calls++;
    if (url.includes('/jobs/')) return report;
    return url.includes(api.id)?api:diff;
  };
  await button.listeners.click();
  assert.match(panel.textContent,/orders\.ts:11/);
  let loading;
  if (pending) {
    ctx.api=async(method,url)=>url.includes(api.id)?api:new Promise(resolve=>{finish=resolve;});
    loading=button.listeners.click();
    assert.match(panel.textContent,/Checking both/);
  }
  nav.abort();
  assert.doesNotMatch(panel.textContent,/orders\.ts:11|Checking both/);
  if (pending) finish(diff);
  await loading;
  assert.equal(button.disabled,true);
  ctx.api=async()=>{calls++;throw Error();};
  await button.listeners.click();
  assert.equal(calls,5);
  assert.doesNotMatch(panel.textContent,/orders\.ts:11|Checking both/);
});

async function javaComparison(paired,added=[[6,7],[10,10]]) {
  const ctx=makeContext(),{report,diff}=reviewedOrder(),nav=new AbortController();
  const file='src/Orders$Api.java',pin={id:'shop__api__3',repo:report.args[2],head:report.args[3],
    base:diff.base,context:'1'.repeat(64),validation:'2'.repeat(64)};
  const api={...pin,files:[{path:file,added}]};
  report.flows[0].steps[3]={file,label:'save order',line:9,quote:'save(order);',javaRange:{start:6,end:60}};
  const runs=[diff,api].map((r,i)=>({id:r.id,repo:r.repo,pr:i+2,complete:true,status:'EXECUTED_PASS'}));
  vm.runInContext('state.runs.prs='+JSON.stringify(runs),ctx);
  const panel=ctx.reviewedDiffPanel({args:report.args,id:'saved'},report,nav.signal);
  const nodes=n=>[n,...(n.children||[]).flatMap(nodes)];
  const select=nodes(panel).find(n=>n.tagName==='select');
  select.value=pin.id;
  select.listeners.change();
  if (paired) {
    const second=nodes(panel).find(n=>n.attributes?.['aria-label']==='Other reviewed diff');
    second.value=diff.id;
    second.listeners.change();
  }
  const lines=['\tif (label) {\r','  show("<input>"); '],calls=[];
  const data={report,api,diff,excerpt:{...pin,file,start:6,end:7,lines}};
  ctx.api=async(method,url)=>{
    calls.push([method,url]);
    if (url.includes('/flow-excerpt?')) return data.excerpt;
    if (url.includes('/jobs/')) return data.report;
    return url.includes(pin.id)?data.api:data.diff;
  };
  await nodes(panel).find(n=>n.tagName==='button').listeners.click();
  assert.equal(calls.length,paired?5:2);
  assert.ok(!calls.some(([,url])=>url.includes('/flow-excerpt')));
  const buttons=nodes(panel).filter(n=>n.tagName==='button' && n.textContent==='Show added lines');
  assert.equal(buttons.length,added.length);
  const click=(i=0)=>buttons[i].listeners.click();
  const code=()=>nodes(panel).filter(n=>n.attributes?.['data-added-lines']!==undefined);
  return {panel,calls,nav,select,data,click,code,buttons,nodes};
}

for (const paired of [false,true]) test('Java additions are read on demand from the API review '+(paired?'with the client':'alone'),async()=>{
  const {panel,calls,data,click,buttons,code,nodes}=await javaComparison(paired);
  const {id,lines,...expected}=data.excerpt;
  assert.match(panel.textContent,/cited call at line 9/i);
  assert.match(panel.textContent,/Added lines 6–7/);
  calls.length=0;
  await click();
  const [path,query]=calls[0][1].split('?');
  assert.equal(path,'/api/prs/'+id+'/flow-excerpt');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(query)),{...expected,start:'6',end:'7'});
  assert.equal(calls.filter(([,url])=>url.endsWith('?view=pair-pin')).length,paired?2:0);
  assert.equal(calls.at(-1)[1],'/api/jobs/saved/flows');
  assert.ok(calls.every(([method])=>method==='GET'));
  assert.equal(code().length,1);
  assert.equal(code()[0].textContent,lines.join('\n'));
  assert.ok(!nodes(panel).some(n=>n.tagName==='input'));
  assert.equal(buttons[0].getAttribute('aria-expanded'),'true');
  await click();
  assert.equal(code().length,0);
  assert.match(panel.textContent,/save\(order\)/);
  assert.equal(buttons[0].getAttribute('aria-expanded'),'false');
  data.excerpt={...data.excerpt,start:10,end:10,lines:['return order;']};
  await click(1);
  assert.equal(code()[0].textContent,'return order;');
});

test('a Java excerpt must match the selected range, both current reviews and the saved report',async()=>{
  const {data,click,code,panel}=await javaComparison(true);
  const original={...data};
  for (const key of ['id','repo','base','head','context','validation','file','start','end','lines']) {
    data.excerpt={...original.excerpt,[key]:null};
    await click();
    assert.equal(code().length,0,key);
    assert.match(panel.textContent,/unavailable/i);
  }
  for (const lines of [['too short'],['unexpected',3],['hidden\nline','after'],['\u20ac'.repeat(6000),'overflow']]) {
    data.excerpt={...original.excerpt,lines};
    await click();
    assert.equal(code().length,0);
  }
  data.excerpt=Promise.reject(Error('private error details'));
  await click();
  assert.doesNotMatch(panel.textContent,/private error details/);
  assert.equal(code().length,0);
  data.excerpt=original.excerpt;
  for (const key of ['api','diff','report']) {
    data[key]={...original[key],context:'new revision'};
    await click();
    assert.equal(code().length,0,key);
    data[key]=original[key];
  }
  await click();
  assert.equal(code().length,1);
});

test('hiding, changing selection or leaving the page discards late Java excerpt responses',async()=>{
  for (const action of ['hide','select','abort']) {
    const {data,click,calls,nav,select,code}=await javaComparison(true);
    const old=data.excerpt;
    let finish;
    data.excerpt=new Promise(resolve=>{finish=resolve;});
    const loading=click();
    const before=calls.length;
    if (action==='hide') {
      await click();
      assert.equal(code().length,0);
      data.excerpt={...old,lines:['new','selection']};
      await click();
    }
    if (action==='select') select.listeners.change();
    if (action==='abort') nav.abort();
    const checkpoint=calls.length;
    finish(old);
    await loading;
    assert.equal(calls.length,checkpoint,action);
    if (action==='hide') assert.equal(code()[0].textContent,'new\nselection');
    else {
      assert.equal(calls.length,before,action);
      assert.equal(code().length,0,action);
    }
  }
});

test('long Java additions keep their coordinates and explain why the preview is unavailable',async()=>{
  const {panel,click,calls,code}=await javaComparison(false,[[11,51]]);
  await click();
  assert.equal(calls.length,2);
  assert.equal(code().length,0);
  assert.match(panel.textContent,/11–51/);
  assert.match(panel.textContent,/40 lines/);
});

test('form field lookup keeps separate writes, their own limits and gaps, and resets both filters',()=>{
  const {discoveryResult}=makeContext(), report=orderDiscovery(), [first]=report.flows;
  const rule=(field,label='Required')=>({field,label,refs:[first.steps[0]]});
  first.form.rules=[rule('code'),rule('code','Digits only')];
  report.flows.push({...first,method:'update',verb:'put',route:'/other',lengthPairs:[]},
    {...first,method:'cancel',form:{rules:[rule('Code')]}},
    {...first,method:'delete',verb:'delete',form:null});
  const view=discoveryResult(report,{id:'active'});
  const nodes=el=>[el,...(el.children||[]).flatMap(nodes)];
  const find=label=>nodes(view).find(el=>el.attributes?.['aria-label']===label);
  const shown=()=>nodes(view).filter(el=>el.tagName==='details'&&el.className==='panel');
  const field=find('Form field'), group=find('Flow filter');
  assert.ok(field);
  assert.equal(shown().length,4);
  assert.equal(field.children.find(o=>o.attributes.value==='code').textContent,'code (2)');
  field.value='code';
  field.listeners.change();
  assert.equal(shown().length,2);
  const [create,edit]=shown().map(el=>el.children[0].textContent);
  assert.match(create,/POST \/orders/);
  assert.match(create,/Required.*Digits only/);
  assert.match(create,/API length 1–20/);
  assert.match(edit,/PUT \/other/);
  assert.match(edit,/API length unknown/);
  group.value='delete';
  group.listeners.change();
  assert.equal(shown().length,0);
  assert.match(view.textContent,/No writes/);
  nodes(view).find(el=>el.tagName==='button'&&el.textContent==='Show all writes').listeners.click();
  assert.equal(field.value,'');
  assert.equal(group.value,'all');
  assert.equal(shown().length,4);
});

test('form field lookup requires cited form rules and a unique supported API range in this report',()=>{
  const {discoveryResult}=makeContext(), report=orderDiscovery(), [row]=report.flows;
  const render=()=>discoveryResult(report,{id:'active'});
  const lookup=view=>view.children.flatMap(el=>el.children||[]).find(el=>el.attributes?.['aria-label']==='Form field');
  row.form=null;
  assert.equal(lookup(render()),undefined);
  row.form={rules:[{field:'missing',label:'Unknown',refs:[]}]};
  assert.equal(lookup(render()),undefined);
  row.form.rules.push({field:'code',label:'Required',refs:[row.steps[0]]});
  const [pair]=row.lengthPairs;
  for(const pairs of [[pair,pair],[{...pair,refs:[]}],[{...pair,api:[20,1]}],[{...pair,field:'Code'}],undefined]){
    row.lengthPairs=pairs;
    const view=render(), select=lookup(view);
    select.value='code';
    select.listeners.change();
    assert.match(view.textContent,/API length unknown/);
    assert.doesNotMatch(view.textContent,/missing \(1\)/);
  }
});

test('saved reports compare each field in both directions and ignore moved lines',()=>{
  const {flowDelta}=makeContext();
  const before=orderDiscovery(), after=orderDiscovery();
  after.flows[0].lengthPairs[0].refs[0].line++;
  assert.equal(flowDelta(before,after).changes.length,0);
  for (const side of ['client','api']) {
    const pair=after.flows[0].lengthPairs[0];
    pair[side]=[10,10];
    const delta=flowDelta(before,after);
    assert.equal(delta.fields,1);
    assert.equal(delta.changes.length,1);
    assert.equal(delta.changes[0].side,side);
    assert.equal(delta.changes[0].before.refs[0].line,5);
    assert.equal(delta.changes[0].after.refs[0].line,6);
    assert.deepEqual([...delta.changes[0].samples.removed],[9,11]);
    assert.deepEqual([...flowDelta(after,before).changes[0].samples.added],[9,11]);
    pair[side]=[1,20];
  }
});

test('unmatched writes, duplicate fields, legacy reports and incomplete evidence remain gaps',()=>{
  const {flowDelta}=makeContext();
  const baseline=orderDiscovery();
  for (const change of [
    (r,f)=>r.flows.push(f),r=>r.flows.pop(),(r,f)=>f.route='/other',(r,f)=>f.method='other',
    (r,f)=>f.steps[2]=null,(r,f)=>f.steps[2].label='other',(r,f)=>f.verb='put',
    (r,f)=>delete f.lengthPairs,(r,f)=>f.lengthPairs.push(f.lengthPairs[0]),
    (r,f)=>f.lengthPairs[0].refs=[],(r,f)=>f.form=null
  ]) {
    const target=orderDiscovery();
    target.flows[0].lengthPairs[0].api=[2,5];
    change(target,target.flows[0]);
    for (const delta of [flowDelta(baseline,target),flowDelta(target,baseline)]) {
      assert.equal(delta.fields,0);
      assert.equal(delta.changes.length,0);
      assert.ok(delta.gaps.length);
    }
  }
  for (const index of [0,2]) {
    const target=orderDiscovery();
    target.args[index]='different/repo';
    assert.throws(()=>flowDelta(baseline,target),/repositories/);
  }
});

test('saved request changes require the exact server snapshot and one supported operation',()=>{
  const {requestLinks,requestPeer}=makeContext();
  const sample=()=>({args:['request-fields','app/api','4'.repeat(40),'3'.repeat(40),'api.json'],
    requests:{changes:[{key:'POST /orders',id:'save',fields:[]}],gaps:[]}});
  const report=clientSample();
  assert.equal(requestLinks(report,sample()).get(report.operations[0]).id,'save');
  for (const i of [0,1,2,3,4]) {
    const x=sample(); x.args[i]+='x';
    assert.equal(requestPeer(report.args,x.args),false);
  }
  for (const change of [
    (x,y,z)=>z.unique=false,(x,y,z)=>z.id='edit',(x,y,z)=>z.verb='put',(x,y,z)=>z.route='/cart',
    (x,y,z)=>z.server=null,(x,y,z)=>x.operations.push(z),
    (x,y)=>y.requests.gaps.push({key:'POST /orders'}),(x,y)=>y.requests.changes.push(y.requests.changes[0])
  ]) {
    const x=clientSample(),y=sample();
    change(x,y,x.operations[0]);
    assert.equal(requestLinks(x,y).size,0);
  }
  assert.throws(()=>requestLinks(report,{...sample(),dtos:{}}));
});

function clientSample() {
  const args=['client-operations','app/web','1'.repeat(40),'app/mobile','2'.repeat(40),'app/api','3'.repeat(40),
    'web.ts','mobile.dart','server.ts','api.json','/orders','@orders/sdk','package:orders/api.dart','','',''];
  const row={id:'save',verb:'post',route:'/orders',unique:true,api:4,web:[10],mobile:[7],server:24};
  return {args,operations:[row]};
}

test('client reference comparisons preserve the selected role and distinguish omitted from missing',()=>{
  const app=makeContext();
  for (const client of ['web','mobile']) {
    const other=client==='web'?'mobile':'web';
    const base=clientSample();
    for (const i of client==='web'?[3,4,8,13]:[1,2,7,12,14]) base.args[i]='';
    base.args.push(client);
    base.operations[0][other]=null;
    const current=structuredClone(base);
    current.args[client==='web'?2:4]='9'.repeat(40);
    current.operations[0][client]=[];
    assert.equal(app.clientChanges(base,current)[0].labels.join(),(client==='web'?'Web':'Mobile')+' 1 → 0');
    assert.throws(()=>app.clientChanges(base,clientSample()));
    current.operations[0][other]=[];
    assert.throws(()=>app.clientChanges(base,current));
  }
});

test('client comparison ignores line moves and keeps route changes separate from ID or count changes',()=>{
  const app=makeContext(), before=clientSample(), after=clientSample();
  after.args[4]='4'.repeat(40);
  const row=after.operations[0];
  Object.assign(row,{web:[200],api:800,mobile:[5],server:82});
  assert.equal(app.clientChanges(before,after).length,0);
  for (const patch of [{id:'submit'},{unique:false},{web:[]},{mobile:[5,9]},{server:null}]) {
    assert.equal(app.clientChanges(before,{...after,operations:[{...row,...patch}]}).length,1);
  }
  for (const patch of [{verb:'put'},{route:'/orders/{id}'}]) {
    const diff=app.clientChanges(before,{...after,operations:[{...row,...patch}]});
    assert.equal(diff.length,2);
    assert.ok(diff.some(x=>!x.before)&&diff.some(x=>!x.after));
  }
  assert.throws(()=>app.clientChanges(before,{...after,operations:[row,row]}));
});

test('client comparison locks all roles and options, allowing only revision edits',()=>{
  const app=makeContext(), {args}=clientSample();
  for (let i=0;i<args.length;i++) {
    const next=args.slice();
    next[i]='f'.repeat(40);
    assert.equal(app.sameClientScope(args,next),[2,4,6].includes(i));
  }
  assert.equal(app.sameClientScope(args,args.slice(0,-1)),false);
  assert.equal(app.sameClientScope(args,[...args,'extra']),false);
  const next=args.slice();
  next[2]='HEAD';
  assert.equal(app.sameClientScope(args,next),false);
});

test('client comparison drops delayed evidence and warns about missing reports without starting jobs',async()=>{
  const app=makeContext();
  await new Promise(resolve=>setImmediate(resolve));
  const state=vm.runInContext('state',app), report=clientSample();
  const job={id:'now',kind:'discovery',status:'succeeded',args:report.args};
  const alt=clientSample();
  alt.args[2]='5'.repeat(40);
  const old={...job,id:'old',args:alt.args};
  state.jobs=[job,old,{...old,id:'lost'},{...old,status:'failed',id:'broken'}];
  let resume;
  app.api=async(method,path)=>{
    assert.equal(method,'GET');
    if(path==='/api/jobs/old/flows')return new Promise(resolve=>{resume=resolve;});
    if(path==='/api/jobs/now/flows')return report;
    throw Error('Missing');
  };
  const panel=app.clientComparison(report,job);
  const find=el=>el.tagName==='select'?el:el.children?.map(find).find(Boolean);
  const select=find(panel);
  assert.equal(select.children.length,3);
  select.value='old';
  const pending=select.listeners.change();
  select.value='lost';
  await select.listeners.change();
  resume(alt);
  await pending;
  assert.match(panel.textContent,/Comparison unavailable/);
  assert.doesNotMatch(panel.textContent,/No reference count/);
});

test('a delayed baseline cannot replace the new choice or hide a failed read',async()=>{
  const app=makeContext();
  await new Promise(resolve=>setImmediate(resolve));
  const report=orderDiscovery(), {state}=vm.runInContext('({state})',app);
  const job={id:'active',kind:'discovery',status:'succeeded',args:report.args};
  state.jobs=[job,{...job,id:'old'},{...job,id:'new'},{...job,id:'failed',status:'failed'},
    {...job,id:'other',args:['shop/mobile',...report.args.slice(1)]}];
  const panel=app.flowComparison(job,report);
  const select=panel.children[1].children.find(el=>el.tagName === 'select');
  assert.equal(select.children.length,3);
  let finish;
  app.api=async(method,url)=>{
    assert.equal(method,'GET');
    if (url === '/api/jobs/old/flows') return new Promise(resolve=>{finish=resolve;});
    throw Error('Report unavailable');
  };
  select.value='old';
  const first=select.listeners.change();
  select.value='new';
  await select.listeners.change();
  finish(report);
  await first;
  assert.match(panel.textContent,/Report unavailable/);
  assert.doesNotMatch(panel.textContent,/changed limits/);
  select.value='';
  await select.listeners.change();
  assert.doesNotMatch(panel.textContent,/Report unavailable/);
});

test('manual readback keeps the GET, path IDs and API citations together in the card and brief',async()=>{
  const app=makeContext(), report=orderDiscovery(), row=report.flows[0];
  const file='openapi.yml';
  row.form=null;
  row.lengthPairs=[];
  row.verb='put';
  row.route='/orders/{key}';
  row.steps[2]={file,line:6,label:'saveOrder'};
  const refs=['/orders/{key}:','get:','operationId: readOrder'].map((quote,i)=>({file,line:i+1,quote}));
  row.readback={operation:'readOrder',refs};
  const hint=app.readbackHint(report,row);
  assert.equal(hint.className,'readback-hint');
  const panel=app.flowBrief(report,row);
  let copied;
  app.copyText=text=>{copied=text;};
  await panel.children.find(el=>el.tagName==='button').listeners.click();
  for(const text of [hint.textContent,panel.textContent,copied]){
    for (const token of ['GET /orders/{key}','readOrder','Not run','same','ID',...refs.map(r=>file+':'+r.line)])
      assert.ok(text.includes(token),token);
  }
  for(const ref of refs)assert.ok(hint.textContent.includes(ref.quote));
  for(const patch of [{readback:null},{verb:'post'},{route:'/other/{id}'},
    {readback:{operation:'other',refs}},{readback:{operation:'readOrder',refs:refs.slice(1)}},
    {readback:{operation:'readOrder',refs:refs.map(r=>({...r,file:'other.yml'}))}}]){
    const other={...row,...patch};
    assert.equal(app.readbackHint(report,other),null);
    assert.doesNotMatch(app.flowBrief(report,other).textContent,/GET \/orders|readOrder/);
  }
});

test('a date check in the copied brief includes source locations without copying raw expressions',async()=>{
  const app=makeContext(),report=orderDiscovery(),row=report.flows[0];
  const refs=[10,11,12,21,22].map(line=>({file:'shop.ts',line,quote:'private expression'}));
  row.form=null;
  row.lengthPairs=[];
  row.dateCheck={field:'due',refs};
  const panel=app.flowBrief(report,row);
  let copied;
  app.copyText=text=>{copied=text;};
  await panel.children.find(el=>el.tagName==='button').listeners.click();
  for (const token of ['due','YYYY-MM-DD','after reload','Not run',...refs.map(r=>'shop.ts:'+r.line)]) {
    assert.ok(copied.includes(token),token);
  }
  assert.doesNotMatch(copied,/private expression/);
  delete row.dateCheck;
  assert.doesNotMatch(app.flowBrief(report,row).textContent,/YYYY-MM-DD/);
});

test('field comparisons distinguish both transitions and never infer a write from HTTP',()=>{
  const {compareField}=makeContext();
  const sample={expected:'04',sent:'04',read:'04',code:'201',same:true,done:true};
  const result=patch=>Array.from(compareField({...sample,...patch}).pairs);
  const yes='Same',no='Different',unknown='Unknown';
  assert.deepEqual(result({}),[yes,yes,yes]);
  assert.deepEqual(result({expected:'4'}),[no,yes,no]);
  assert.deepEqual(result({sent:'04 '}),[no,no,yes]);
  assert.deepEqual(result({read:'4'}),[yes,no,no]);
  assert.deepEqual(result({read:'4',sent:' 4'}),[no,no,no]);
  assert.deepEqual(result({expected:''}),[unknown,yes,unknown]);
  assert.deepEqual(result({sent:'a\nb'}),[unknown,unknown,yes]);
  for (const patch of [{done:false,code:'202'},{same:false},{done:undefined},{read:''}]) {
    assert.deepEqual(result(patch),[yes,unknown,unknown]);
  }
  for (const code of ['200','202','204','409','500','','2e2','600']) assert.deepEqual(result({code}),[yes,yes,yes]);
  for (const code of ['2e2','600',' 201','99','100']) assert.equal(compareField({...sample,code}).response,'Unknown');
  assert.equal(compareField({...sample,code:'202'}).response,'Accepted');
  assert.equal(compareField({...sample,code:'500'}).response,'Non-2xx');
  assert.equal(compareField(sample).response,'2xx');
  assert.equal(compareField(sample).next.length,0);
  assert.equal(compareField({...sample,sent:'changed'}).next.length,2);
  assert.match(compareField({...sample,read:'x',sent:''}).next[0],/outgoing/);
  assert.equal(compareField({...sample,read:'x',done:false}).next.length,0);
});

test('a manual field check forgets values and confirmations on close',()=>{
  const app=makeContext(), row=new Element('details');
  let notify;
  const watched=[];
  app.MutationObserver=class {
    constructor(fn) { notify=fn; }
    observe(el,options) { watched.push(el); assert.equal(options.attributeOldValue,true); }
  };
  const panel=app.fieldCheck(row);
  assert.deepEqual(watched,[panel,row]);
  function all(el) {return [el,...(el.children || []).flatMap(all)];}
  const controls=all(panel).filter(el=>['textarea','input'].includes(el.tagName));
  assert.equal(controls.length,6);
  for (const el of controls) {
    assert.equal(el.getAttribute('autocomplete'),'off');
    if (el.getAttribute('type')==='checkbox') el.checked=true;
    else el.value=el.tagName==='textarea'?'<private>':'201';
  }
  panel.listeners.input({target:controls.at(-1)});
  assert.doesNotMatch(panel.textContent,/private|PASS|FAIL/);
  assert.match(panel.textContent,/Same/);
  // Closing and immediately reopening a write may coalesce its toggle events.
  row.open=panel.open=true;
  notify([{target:row,oldValue:''},{target:row,oldValue:null}]);
  assert.equal(panel.open,false);
  for (const el of controls) {
    if (el.getAttribute('type')==='checkbox') assert.equal(el.checked,false);
    else assert.equal(el.value,'');
  }
  assert.doesNotMatch(panel.textContent,/Same/);
});

function releasePair(client,server) {
  const r=orderDiscovery();
  r.args[1]=client.repeat(40);
  r.args[3]=server.repeat(40);
  const f=r.flows[0], p=f.lengthPairs[0];
  p.client=[10,10];
  p.api=server==='b' ? [1,20] : [10,10];
  p.refs=[...p.refs,...p.refs,...p.refs];
  f.form.rules.forEach(rule=>{rule.limit=10;});
  return r;
}

test('mixed versions use saved pairs only, with full pins and roles',async()=>{
  const app=makeContext();
  const base=releasePair('a','b'), current=releasePair('c','d');
  const cross=releasePair('a','d'), other=releasePair('c','b');
  const job={kind:'discovery',status:'succeeded',id:'cross',args:cross.args};
  const prefix=structuredClone(job);
  prefix.args[1]='a'.repeat(39)+'e';
  const rows=[prefix,{...job,status:'failed'},{...job,args:['x',...cross.args.slice(1)]}];
  const reads=[];
  app.api=async(method,url)=>{reads.push([method,url]);return cross;};
  const pairs=await app.releaseReports(base,current,[...rows,job]);
  assert.deepEqual(reads,[['GET','/api/jobs/cross/flows']]);
  assert.equal(pairs[1].report,cross);
  assert.equal(pairs[2].report,undefined);
  assert.match(pairs[2].gap,/No saved/);
  const wrong=await app.releaseReports(base,current,[{...job,args:other.args}]);
  assert.match(wrong[2].gap,/unavailable/i);
  const duplicate=await app.releaseReports(base,current,[job,{...job,id:'again'}]);
  assert.match(duplicate[1].gap,/Multiple/);
  app.api=async()=>{throw Error('changed');};
  assert.match((await app.releaseReports(base,current,[job]))[1].gap,/unavailable/i);
});

test('release comparison distinguishes missing evidence from equal or different limits',()=>{
  const {releaseFields}=makeContext();
  const reports=[releasePair('c','d'),releasePair('a','d'),releasePair('c','b'),releasePair('a','b')];
  const fields=rs=>releaseFields(rs.map(report=>({report})));
  const [field]=fields(reports);
  assert.deepEqual(Array.from(field.cells,c=>c.different),[false,false,true,true]);
  for(const breakLink of [
    (r,f)=>r.flows.push(f),(r,f)=>f.lengthPairs.push(f.lengthPairs[0]),
    (r,f)=>f.steps[2]=null,(r,f)=>f.form.rules.pop(),(r,f)=>f.form.rules[0].refs=[],
    (r,f)=>f.form.rules[0].limit=9,(r,f)=>f.lengthPairs[0].refs.pop(),
    (r,f)=>f.lengthPairs[0].api=[12,3],(r,f)=>delete f.lengthPairs
  ]) {
    const rs=structuredClone(reports);
    breakLink(rs[1],rs[1].flows[0]);
    assert.equal(fields(rs)[0].cells[1],null);
  }
  reports[0].flows=[];
  assert.equal(fields(reports)[0].cells[0],null);
});
