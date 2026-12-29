'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { renderReport } = require('../src/lib/report');
const { fixture } = require('./fixtures/reviewer-summary');
const { writeJsonAtomic, sha256 } = require('../src/lib/util');

function run(t, options) {
  const x = fixture(options);
  t.after(x.cleanup);
  x.render = () => renderReport(x.runDir, x.validation, x.identity);
  x.summary = () => {
    const md = x.render();
    assert.match(md, /## Reviewer summary\n/);
    return md.split('## Reviewer summary\n')[1].split('## Review brief')[0];
  };
  return x;
}

test('suggested fix names only the file whose reviewed quote contains the old code', t => {
  const x = run(t);
  const packet = path.join(x.dir, 'packets/technical/T1.json');
  const f = JSON.parse(fs.readFileSync(packet, 'utf8')).findings[0];
  f.fix = {kind:'code_change', asis:'  check();\r\nreturn fee;', tobe:'return tax;', reason:'Check the fee'};
  const match = {...f.evidence[0], path:'Fee.java', quote:'check();\nreturn fee;'};
  const label = (...extra) => {
    writeJsonAtomic(packet, {findings:[{...f, evidence:[...f.evidence,...extra]}]});
    return x.render().split('\n').find(line => line.startsWith('**Suggested fix**'));
  };
  assert.equal(label(match, match), '**Suggested fix** (Fee.java) — Check the fee');
  assert.match(label(match, {...match,path:'Other.java'}), /multiple files/i);
  assert.match(label({...match,revision:'base'}), /unconfirmed/i);
  assert.match(label({...match,repo:'other/project'}), /unconfirmed/i);
  assert.match(label(), /unconfirmed/i);
});

test('report keeps decisions and reads a bound snapshot once for both sections', t => {
  const x = run(t);
  const original = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', function(file, ...args) {
    if (String(file).endsWith('behavior.json')) reads++;
    return original(file, ...args);
  });
  const before = JSON.stringify(x.validation);
  const md = x.render();
  assert.equal(reads, 1);
  assert.equal(JSON.stringify(x.validation), before);
  assert.ok(md.indexOf('## Reviewer summary') > md.indexOf('human gate REVIEW'));
  const top = md.split('## Review brief')[0];
  assert.match(top, /T1-technical-F1.*Refund.java:22/);
  assert.match(top, /C41.*Shop.java:41/);
  assert.match(top, /compatible 40/);
  assert.match(top, /base 1 event.*NO_INTERVENING_MUTATION.*→ head 2 event/);
  assert.match(top, /MAY_CHANGE.*POTENTIAL_IMPACT/);
  assert.match(top, /execution UNKNOWN/i);
  assert.match(md, /## Observable behavior/);
  assert.match(md, /## Findings/);
  const links = [...top.matchAll(/\]\(#(arw-[\w-]+)\)/g)];
  assert.ok(links.length >= 2);
  for (const [, anchor] of links) assert.equal(md.split('id="' + anchor + '"').length, 2);
});

test('no hidden, advisory or withdrawn finding returns as a blocker', t => {
  const x = run(t);
  const v = x.validation;
  const first = v.findings[0];
  const add = (id, patch) => ({ ...first, id, ...patch });
  v.findings = [
    add('open', { cluster_id: 'one' }), add('alias', { cluster_id: 'one' }),
    add('removed', { state: 'withdrawn' }), add('doubt', { state: 'disputed' }),
    add('maybe', { bucket: 'needs_verification' }), add('decision', { bucket: 'question' }),
    add('advice', { suggestion: true }), add('existing', { bucket: 'pre_existing' }),
    add('third', {}), add('fourth', {}), add('low', { severity: 'P3' }),
  ];
  writeJsonAtomic(path.join(x.dir, 'packets/technical/T1.json'), { findings: v.findings });
  writeJsonAtomic(path.join(x.dir, 'synthesis.json'), { aliases: [{ id: 'alias', duplicate_of: 'open' }], overview: [], unverified: [] });
  v.synthesis = {valid: true};
  const top = x.summary();
  assert.match(top, /Open blockers \(4\).*doubt.*disputed.*fourth.*open.*third/);
  assert.doesNotMatch(top, /`(?:alias|removed|advice|existing|low)`/);
  assert.match(top, /maybe.*needs_verification/);
  assert.match(top, /decision.*question/);
  assert.equal(top.match(/\]\(#arw-priority-/g).length, 3);
  assert.match(top, /3 more in the detailed report/);
  assert.match(x.render(), /`third` · confidence/);
});

test('no caller is not proof of no impact, and high-risk text remains literal', t => {
  const x = run(t, { size: 0 });
  x.identity.title = 'Bad `\n## New heading [click](link) <img src=x>';
  const top = x.summary();
  assert.match(top, /Reachability unknown/);
  assert.doesNotMatch(top, /\n## New heading/);
  assert.match(top, /`Bad \? ## New heading .*<img src=x>`/);
});

test('paired states join by ID only and preserve partial data', t => {
  const { behaviorSummary } = require('../src/lib/reviewer-summary');
  const { b } = run(t);
  const state = b.effective_states[0];
  b.changes.unshift({ id: 'X2' });
  b.effective_states.push({ change_id: 'X2', head: state.head, status: 'UNKNOWN' });
  const text = () => behaviorSummary(b).join('\n');
  assert.match(text(), /X2.*base unknown → head 2/);
  assert.match(text(), /X1.*base 1.*head 2/);
  b.assessments.push(b.assessments[0]);
  assert.doesNotMatch(text(), /X1/);
  b.effective_states.push(b.effective_states[1]);
  assert.match(text(), /2 unmatched or ambiguous/);
  assert.doesNotMatch(text(), /base 1|head 2/);
  b.changes.push(b.changes[0]);
  b.effective_states.pop();
  assert.doesNotMatch(text(), /X2/);
  assert.match(behaviorSummary({ gaps: [{ reason: 'ANALYZER_UNAVAILABLE' }] }).join(' '), /unavailable/);
});

test('execution imports only describe their own scenarios', t => {
  const { behaviorSummary } = require('../src/lib/reviewer-summary');
  const { b } = run(t);
  const signed = { status:'OBSERVED_EQUAL', scenario_id:'refund', observable_id:'O1' };
  const rejected = { status:'UNVERIFIED_IMPORT', scenario_id:'untrusted' };
  assert.match(behaviorSummary(b, [rejected]).join(' '), /Execution UNKNOWN/);
  const top = behaviorSummary(b, [signed, rejected]).join(' ');
  assert.match(top, /refund.*O1.*OBSERVED_EQUAL/);
  assert.doesNotMatch(top, /untrusted/);
});

test('Impact highlights differing decisions and links every owner without treating gaps as decisions', t => {
  const x = run(t, {size: 2});
  const rows = x.validation.impacts;
  const add = (i, unit_id, verdict) => rows.push({...rows[i], unit_id, verdict});
  add(0, 'T2', 'compatible');
  add(0, 'T3', 'not_answered');
  add(1, 'T4', 'broken');
  const before = x.render();
  assert.doesNotMatch(before, /each was answered|Differing caller verdicts/);
  assert.match(before, /T3 \| not_answered/);
  add(0, 'T5', 'not_affected');
  add(1, 'T6', 'compatible');
  const original = JSON.stringify(rows);
  const md = x.render();
  assert.equal(JSON.stringify(rows), original);
  assert.match(md, /Differing caller verdicts \(2\)/);
  const differences = md.split('\n').filter(l => l.includes('](#arw-impact-'));
  assert.equal(differences.length, 2);
  assert.match(differences[0], /C1.*compatible.*compatible.*not_answered.*not_affected/);
  assert.match(differences[1], /C2.*cannot_determine.*broken.*compatible/);
  const links = [...md.matchAll(/\]\(#(arw-impact-\d+)\)/g)].map(m => m[1]);
  assert.equal(new Set(links).size, rows.length);
  rows.forEach((row, i) => {
    const marker = '<a id="arw-impact-' + (i + 1) + '"></a>';
    assert.ok(links.includes('arw-impact-' + (i + 1)));
    assert.equal(md.split(marker).length, 2);
    assert.ok(md.split(marker)[1].split('\n')[0].includes('| ' + row.unit_id + ' |'));
  });
});

test('a broken caller precedes a lower severity defect and links to its own row', t => {
  const x = run(t, {size: 1});
  x.validation.findings[0].severity = 'P3';
  x.validation.impacts[0].verdict = 'broken';
  assert.match(x.summary(), /Broken caller.*arw-priority-1.*C1/);
  assert.match(x.render(), /<a id="arw-priority-1"><\/a>C1/);
});

for (const [intent, expected] of [['requirement', 'APPROVED'], ['requirement-unapproved', 'UNCONFIRMED'], [undefined, 'INTENT UNKNOWN']]) {
  test('intent from frozen evidence ' + expected, t => {
    const x = run(t, { intent, behavior: false });
    x.identity.ticket = 'T-42';
    const top = x.summary();
    assert.ok(top.includes(expected));
    assert.match(top, /unavailable/i);
  });
}

// A voucher review had three successful jobs and two unresolved rules.
// The first instruction pointed to job errors that did not exist.
test('incomplete reviews direct readers to recorded gaps and unit errors', t => {
  const x = run(t);
  const v = x.validation;
  const original = x.render();
  v.complete = false;
  v.status = 'EXECUTED_FAIL';
  v.gaps = ['I1 unresolved', 'I2 unresolved'];
  const directions = () => x.summary().split('\n').find(line => line.includes('**INCOMPLETE**'));
  assert.match(directions(), /\[2 gaps\]\(#arw-gaps\)/);
  assert.doesNotMatch(x.summary(), /job errors/i);
  assert.match(x.render(), /<a id="arw-gaps"><\/a>\n\n## Not verified\n\n- I1 unresolved/);
  v.jobs.push({unit_id:'F1', role:'technical', status:'INCONCLUSIVE', errors:['invalid evidence']});
  assert.match(directions(), /\[job errors\]\(#arw-units\)/);
  assert.match(directions(), /\[2 gaps\]\(#arw-gaps\)/);
  assert.match(x.render(), /<a id="arw-units"><\/a>\n\n## Units/);
  v.gaps = ['I1 unresolved'];
  assert.match(directions(), /\[1 gap\]/);
  v.gaps = [];
  assert.doesNotMatch(x.render(), /arw-gaps/);
  assert.match(directions(), /job errors/);
  v.jobs[1].errors = [];
  assert.match(directions(), /\[unit statuses\]\(#arw-units\)/);
  assert.doesNotMatch(directions(), /job errors/);
  v.jobs.pop();
  assert.doesNotMatch(directions(), /job errors|arw-units|arw-gaps/);
  v.complete = true;
  v.status = 'EXECUTED_PASS';
  assert.equal(x.render(), original);
});

test('failed review and open security obligations stay visible beside the recommendation', t => {
  const x = run(t);
  Object.assign(x.validation, { status: 'EXECUTED_FAIL', complete: false, recommendation: 'no_blocking_findings',
    checks: ['fail', 'cannot_determine', 'not_answered'].map((verdict,i) => ({ unit_id:'T1', viewpoint:'CK-SC-'+(i+1), verdict })) });
  const top = x.summary();
  assert.match(top, /INCOMPLETE/);
  for (const c of x.validation.checks) assert.ok(top.includes(c.viewpoint) && top.includes(c.verdict));
});

test('invalid digest, stale head and drift do not supply a behavior comparison', t => {
  const x = run(t);
  const file = path.join(x.dir,'behavior.json');
  x.b.effective_states[0].status = 'tampered';
  writeJsonAtomic(file,{data:x.b,digest:sha256(JSON.stringify(x.b))});
  assert.doesNotMatch(x.summary(), /tampered|MAY_CHANGE/);
  assert.match(x.render(), /Check the snapshot digest/);
  const y = run(t);
  y.validation.drift = ['tool'];
  assert.doesNotMatch(y.summary(), /MAY_CHANGE|C41/);
  y.validation.drift = [];
  y.identity.head_sha = 'wrong';
  assert.doesNotMatch(y.summary(), /MAY_CHANGE|C41/);
});

test('the report tells the reader when a saved excerpt has fewer lines than the citation', t => {
  const x = run(t);
  const packet = path.join(x.dir, 'packets/technical/T1.json');
  const doc = JSON.parse(fs.readFileSync(packet, 'utf8'));
  const ev = doc.findings[0].evidence[0];
  const save = (text) => {
    Object.assign(ev, {start_line:10,end_line:14,quote:text});
    writeJsonAtomic(packet,doc);
    return x.render();
  };
  const text = 'rule\nthreshold\nread\ncompare';
  const md = save(text);
  assert.match(md,/4 lines of saved text.*5 cited lines/);
  assert.ok(md.includes('\n'+text+'\n'));
  assert.match(save('read'), /1 line of saved text.*5 cited lines/);
  assert.doesNotMatch(save(text+'\nend'), /of saved text/);
});
