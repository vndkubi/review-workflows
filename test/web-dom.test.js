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
  addEventListener() {}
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
  const window = { addEventListener() {} };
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
  vm.runInContext(`${source}\nthis.__prTable = prTable; this.__prSummary = prSummary; this.__onboardView = onboardSessionView; this.__briefView = briefView; this.__resolvePrView = resolvePrView;`, context, { filename: 'app.js' });
  return context;
}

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

test('action-first briefView leads with Verdict & blocking findings, shows evidence level, and escapes untrusted text', () => {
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
        label: 'CONFIRMED',
        evidence_level: 'L3',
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
  assert.match(root.textContent, /L3 CONFIRMED/);
  assert.match(root.textContent, /corroborated · 2 votes/);
  assert.ok(root.textContent.includes(evil));
});

test('resolvePrView maps legacy 13 tab names into 4 primary views and sub-tabs', () => {
  const app = makeContext();
  assert.deepEqual([...app.__resolvePrView('Brief')], ['Brief & Decide', null]);
  assert.deepEqual([...app.__resolvePrView('Findings')], ['Findings', null]);
  assert.deepEqual([...app.__resolvePrView('Viewpoints')], ['Spec & Coverage', 'Viewpoints']);
  assert.deepEqual([...app.__resolvePrView('Impact')], ['Spec & Coverage', 'Impact']);
  assert.deepEqual([...app.__resolvePrView('Calls')], ['Diagnostics', 'Calls']);
  assert.deepEqual([...app.__resolvePrView('Logs')], ['Diagnostics', 'Logs']);
});
