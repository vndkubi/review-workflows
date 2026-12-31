'use strict';
// The dashboard's Viewpoints tab: one row per assigned checklist viewpoint,
// one column per unit, each cell the verdict with its note and evidence.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-web-vp-');
const { viewpointView } = require('../src/web/data');

const CHECKLIST = [
  '## Transactions',
  '- CK-TX-1: A read-modify-write of shared state runs in one transaction.',
  '- CK-BZ-1: Boundary conditions match the requirement wording.',
  '',
].join('\n');
const ev = { kind: 'code', path: 'A.java', start_line: 9, end_line: 9, quote: 'if (x > 0) {' };

test('viewpointView: rows in checklist order, cells carry the packet\'s evidence', () => {
  const checks = [
    { unit_id: 'T1', viewpoint: 'CK-BZ-1', verdict: 'fail', note: 'strict >', role: 'technical' },
    { unit_id: 'T1', viewpoint: 'CK-TX-1', verdict: 'pass', note: 'one transaction', role: 'technical' },
    { unit_id: 'B1', viewpoint: 'CK-BZ-1', verdict: 'not_answered', note: '', role: null },
  ];
  const packets = [{ unit_id: 'T1', role: 'technical', packet: { viewpoint_verdicts: [{ viewpoint: 'CK-BZ-1', verdict: 'fail', evidence: [ev], note: 'strict >' }, { viewpoint: 'CK-TX-1', verdict: 'pass', evidence: [], note: 'one transaction' }] } }];
  const v = viewpointView(checks, packets, CHECKLIST);
  assert.deepEqual(v.viewpoints, [
    { id: 'CK-TX-1', text: 'A read-modify-write of shared state runs in one transaction.' },
    { id: 'CK-BZ-1', text: 'Boundary conditions match the requirement wording.' },
  ]);
  assert.deepEqual(v.units, ['T1', 'B1']);
  assert.deepEqual(v.tally, { fail: 1, pass: 1, not_answered: 1 });
  const cell = v.cells.find((c) => c.unit_id === 'T1' && c.viewpoint === 'CK-BZ-1');
  assert.deepEqual(cell.evidence, [ev]);
  assert.deepEqual(v.cells.find((c) => c.unit_id === 'B1').evidence, []);
});

test('viewpointView: a run from before the matrix has none', () => {
  assert.equal(viewpointView(undefined, [], CHECKLIST), null);
  assert.equal(viewpointView([], [], CHECKLIST), null);
});

// ---------- the Impact tab ----------
const { impactView } = require('../src/web/data');

test('conflicting observations cannot hide Java files as not applicable or imply graph reuse', () => {
  const { sourceAnalysis } = require('../src/web/data');
  const disabled = { status:'DISABLED', effective:'none', reason:'NOT_APPLICABLE', selected:0, total:0 };
  const read = (j, impact, graph_metrics) =>
    sourceAnalysis({impact, graph_metrics, capabilities:{javac_ast:j}}).java;
  assert.equal(read(disabled, {javac_total:55}), null);
  assert.equal(read(disabled, {javac_total:0}, {javac_scoped_files:3}), null);
  assert.equal(read(disabled, {javac_total:0}, {javac_scope_mode:'all'}), null);
  const full = {status:'AVAILABLE', effective:'all', total:8, selected:8};
  assert.equal(read(full, {javac_cached:true}, {javac_cached:false}).cached, null);
  assert.equal(read(full, {javac_cached:true}, {javac_cached:true}).cached, true);
});

test('source analysis separates accepted Java scope, failed attempts and index lookups', () => {
  const { sourceAnalysis } = require('../src/web/data');
  const java = { status:'UNAVAILABLE', effective:'none', selected:0, total:8880, attempts:[{selected:139}] };
  const metrics = { pre_freeze_ms:42608, brain_backend:'sqlite', brain_cache_hits:10017, brain_cache_misses:4 };
  const read = (j, m = metrics, impact = {}) => sourceAnalysis({ impact, graph_metrics:m, capabilities:{javac_ast:j} });
  assert.equal(sourceAnalysis(null), null);
  assert.equal(sourceAnalysis({ impact:{} }), null);
  assert.deepEqual(read(java), {
    java:{status:'UNAVAILABLE', selected:0, total:8880, attempted:139, cached:null},
    prepMs:42608, index:{hits:10017, misses:4},
  });
  const all = {status:'PARTIAL', effective:'all', selected:20, total:20};
  assert.deepEqual(read(all, metrics, {javac_cached:false}).java,
    {status:'PARTIAL', selected:20, total:20, attempted:null, cached:false});
  assert.equal(read({...all, total:21}).java, null);
  assert.equal(read({...all, effective:'scoped', selected:21}).java, null);
  assert.equal(read(all, metrics, {javac_total:22}).java, null);
  assert.equal(read({...all, status:'AVAILABLE', effective:'scoped'}).java, null);
  assert.equal(read({...java, status:'DISABLED', reason:'CONFIG_OFF'}).java.status,'DISABLED');
  assert.equal(read({...java, total:0, status:'DISABLED', reason:'NOT_APPLICABLE'}).java.status,'NOT_APPLICABLE');
  assert.equal(read(java,{...metrics,brain_backend:null}).index,null);
  assert.equal(read(java,{...metrics,brain_cache_hits:0,brain_cache_misses:0}).index,null);
  for (const bad of [null, '0', NaN, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, {}]) {
    const data = read({...java,selected:bad},{...metrics,pre_freeze_ms:bad,brain_cache_hits:bad});
    assert.deepEqual(data,{java:null,prepMs:null,index:null});
  }
});

test('impact keeps every owner and separates repositories, overloads and unlinked checks', () => {
  const from = { path:'Call.java', line:8, symbol:'Call.run' };
  const to = { path:'A.java', symbol:'A.run', start:3 };
  const edge = {level:1, from, to, confidence:'resolved'};
  const remote = {...edge, repo:'client'};
  const overload = {...edge, to:{...to, start:14}};
  const impact = {changed:[3,14].map(n=>({...to, start:n, lines:[n,n+4]})), edges:[edge,remote,overload]};
  const cells = [edge,edge,remote,overload,{...edge,confidence:'arity'}].map((e,i)=>({
    ...e, unit_id:'T'+i, caller:'C'+(i||1), role:'technical', verdict:i===1?'broken':'compatible', note:'n'+i,
  }));
  const packets = cells.map(c=>({unit_id:c.unit_id,role:c.role,
    packet:{impact_verdicts:[{caller:c.caller,evidence:[{quote:c.note}]}]}}));
  const view = impactView(impact, cells, packets.reverse());
  const [local, other] = view.declarations[0].callers;
  assert.equal(local.check.evidence[0].quote,'n0');
  assert.deepEqual(local.additionalChecks.map(c=>[c.unit_id,c.verdict,c.evidence[0].quote]),[['T1','broken','n1']]);
  assert.equal(other.check.unit_id,'T2');
  assert.equal(view.declarations[0].callers.length,2);
  assert.deepEqual(view.declarations[1].callers.map(e=>e.check.unit_id),['T3']);
  assert.deepEqual(view.unlinkedChecks.map(c=>c.evidence[0].quote),['n4']);
  assert.deepEqual(view.tally,{compatible:4,broken:1});
  const ambiguous = impactView({...impact,edges:[edge,edge]},cells.slice(0,2),[]);
  assert.equal(ambiguous.unlinkedChecks.length,2);
  assert.ok(ambiguous.unlinkedChecks.every(c=>!c.evidence.length));
});

test('impactView: callers grouped under each changed declaration, with their verdicts', () => {
  const impact = {
    engine: 'structural',
    scanned: 3,
    changed: [{ path: 'A.java', symbol: 'A.run', lines: [3, 9] }, { path: 'b.py', symbol: 'fee', lines: [1, 4] }],
    edges: [
      { level: 1, to: { path: 'A.java', symbol: 'A.run' }, from: { path: 'C.java', line: 7, symbol: 'C.go' }, confidence: 'resolved' },
      { level: 2, to: { path: 'C.java', symbol: 'C.go' }, from: { path: 'D.java', line: 2, symbol: 'D.main' }, confidence: 'resolved' },
      { level: 1, to: { path: 'A.java', symbol: 'A.run' }, from: { path: 'E.java', line: 4, symbol: 'E.x' }, confidence: 'name-only' },
    ],
    truncated: false,
  };
  const cells = [{ unit_id: 'T1', caller: 'C1', from: { path: 'C.java', line: 7, symbol: 'C.go' }, to: { path: 'A.java', symbol: 'A.run' }, confidence: 'resolved', verdict: 'broken', note: 'null now', role: 'technical' }];
  const packets = [{ unit_id: 'T1', role: 'technical', packet: { impact_verdicts: [{ caller: 'C1', verdict: 'broken', evidence: [ev], note: 'null now' }] } }];
  const v = impactView(impact, cells, packets);
  assert.deepEqual(v.tally, { broken: 1 });
  assert.deepEqual(v.declarations.map((d) => [d.symbol, d.callers.map((c) => [c.level, c.from.symbol, c.check ? c.check.verdict : null])]), [
    ['A.run', [[1, 'C.go', 'broken'], [1, 'E.x', null]]],
    ['fee', []],
  ]);
  assert.deepEqual(v.declarations[0].callers[0].check.evidence, [ev]);
  // Deeper levels show how far a change reaches, keyed by the caller they reach through.
  assert.deepEqual(v.deeper.map((e) => [e.level, e.from.symbol, e.to.symbol]), [[2, 'D.main', 'C.go']]);
  assert.equal(impactView(null, [], []), null);
  assert.equal(impactView({ error: 'boom', changed: [], edges: [] }, [], []).error, 'boom');
});
