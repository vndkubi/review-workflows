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

function makeContext() {
  const byId = new Map();
  const body = new Element('body');
  const document = {
    body,
    createElement: (tag) => new Element(tag),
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
    Blob,
    setInterval: () => 0,
    clearInterval() {},
    fetch: () => Promise.reject(new Error('no dashboard server in this test')),
  });
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'public', 'app.js'), 'utf8');
  vm.runInContext(`${source}\nthis.__prTable = prTable; this.__prSummary = prSummary; this.__onboardView = onboardSessionView; this.__briefView = briefView; this.__resolvePrView = resolvePrView; this.__flowsView = flowsView; this.__advisorView = advisorView; this.__findingsView = findingsView; this.__buildFixPrompt = buildFixPrompt; this.__knowledgeView = knowledgeView; this.__handoffView = handoffView;`, context, { filename: 'app.js' });
  return context;
}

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
  assert.match(text, /1 cannot determine/);
  assert.match(text, /0 gaps/);
  assert.match(text, /Verification/);
  assert.equal(elements(table).filter((el) => /badge ok/.test(el.className)).length, 0, 'no green badge while verification is pending');
});

test('pending verification turns only a green badge yellow; a failed run stays red', () => {
  const app = makeContext();
  const table = app.__prTable([{ ...row, status: 'INVALIDATED', recommendation: 'changes_requested', gaps: 3 }]);
  const classes = elements(table).filter((el) => /badge/.test(el.className)).map((el) => [el.className, el.textContent]);
  assert.ok(classes.some(([cls, text]) => cls === 'badge bad' && text === 'INVALIDATED'), 'INVALIDATED keeps its red badge');
  assert.ok(classes.some(([cls, text]) => cls === 'badge bad' && text === 'changes_requested'), 'changes_requested keeps its red badge');
});

test('an unvalidated row is not shown as verified', () => {
  const app = makeContext();
  const table = app.__prTable([{ ...row, validated: false, unverified: 0, cannot_determine: 0, gaps: 0 }]);
  assert.match(table.textContent, /not validated/);
  assert.equal(elements(table).filter((el) => /badge ok/.test(el.className)).length, 0);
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
  elements(summary).find(el => el.tagName === 'button' && el.textContent.includes('Inspect coverage')).listeners.click();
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

test('only findings listed by the brief carry its blocker label', () => {
  const group = vm.runInContext('findingGroup', makeContext());
  const ids = new Set(['a']);
  assert.equal(group({ id: 'a', ui_bucket: 'blocking' }, ids), 'blocking');
  assert.equal(group({ id: 'b', ui_bucket: 'blocking', severity: 'P3' }, ids), 'other');
  assert.equal(group({ id: 'c', ui_bucket: 'needs_verification' }, ids), 'needs_verification');
  assert.equal(group({ id: 'd', ui_bucket: 'blocking' }, null), 'other');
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
  assert.match(summary.textContent, /1 cannot determine/);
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

  // 4. handoffView & knowledgeView
  const hoRoot = new Element('div');
  hoRoot.append(...app.__handoffView({ key: 'T-1', handoff: '# Handoff\n' + evil }));
  assert.equal(elements(hoRoot).filter((el) => ['img', 'script', 'iframe'].includes(el.tagName)).length, 0);
  assert.match(hoRoot.textContent, /Copy handoff/);
  assert.ok(hoRoot.textContent.includes(evil));

  const knRoot = new Element('div');
  knRoot.append(...app.__knowledgeView([{
    repo: 'acme/app',
    runs_distilled: 3,
    defect_hotspots: { 'src/Ctrl.java': { count: 2, runs: 2, severities: ['P1'] } },
    domain_rules: [{ severity: 'P1', path: 'src/Ctrl.java', title: 'Auth required ' + evil }],
    call_chains: [],
    result_codes: ['ERR_AUTH'],
  }]));
  assert.equal(elements(knRoot).filter((el) => ['img', 'script', 'iframe'].includes(el.tagName)).length, 0);
  assert.match(knRoot.textContent, /acme\/app/);
  assert.match(knRoot.textContent, /ERR_AUTH/);
  assert.ok(knRoot.textContent.includes(evil));
});
