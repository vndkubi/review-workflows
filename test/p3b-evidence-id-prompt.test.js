'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const graph = require('../src/lib/evidence-graph');

test('P3B-2: evidence-graph prompt enforces strict ID-only contract across canonical, index, preindexed, empty, off, and behavior modes', () => {
  // 1. Contract off returns empty string
  assert.equal(graph.prompt({ evidence_contract: { version: 1, mode: 'off', repo: 'o/r', refs: [] } }), '');
  assert.equal(graph.prompt({}), '');

  // 2. Canonical ID mode: cites real ref[0].id as JSON array example, bans prose/paths/symbols/quotes, states cross-service & no-blind-copy rules
  const refs = [
    { id: 'EG-abc123def456', kind: 'CALL_PATH', path: 'src/A.java', line: 12 },
    { id: 'EG-999888777666', kind: 'GUARD', path: 'src/A.java', line: 20 },
  ];
  const canonical = graph.prompt({ evidence_contract: { version: 1, mode: 'required', repo: 'o/r', refs } });
  assert.match(canonical, /Evidence links v1 \(required\)/);
  assert.match(canonical, /\["EG-abc123def456"\]/, 'must show real canonical ID as JSON array example');
  assert.match(canonical, /Never put prose, explanations, paths, symbols or code quotes/i);
  assert.match(canonical, /Never use the same ID in both arrays/i);
  assert.match(canonical, /Cross-service references also require quotes covering both endpoints/i);
  assert.match(canonical, /Do not copy the example merely to populate a field/i);
  assert.match(canonical, /UNAVAILABLE and NOT_APPLICABLE require empty supports and counter_evidence/i);

  // 3. Index mode (non-preindexed): uses ["@0"] and keeps alias instructions
  const indexed = graph.prompt({ evidence_contract: { version: 1, mode: 'required', repo: 'o/r', refs } }, { index: true });
  assert.match(indexed, /For supports and counter_evidence use only the ref strings @0, @1/);
  assert.match(indexed, /\["@0"\]/, 'non-preindexed index mode must use @0');

  // 4. Preindexed compact repair subset starting at @3: MUST use ["@3"] and NEVER ["@0"]!
  const subset = [
    { id: 'EG-subset3', kind: 'CALL_PATH', path: 'src/A.java', line: 30, ref: '@3' },
    { id: 'EG-subset5', kind: 'GUARD', path: 'src/A.java', line: 50, ref: '@5' },
  ];
  const preindexed = graph.prompt(
    { evidence_contract: { version: 1, mode: 'required', repo: 'o/r', refs: subset } },
    { index: true, preindexed: true, compact: true },
  );
  assert.match(preindexed, /\["@3"\]/, 'preindexed subset must use first.ref (@3)');
  assert.doesNotMatch(preindexed, /Example of the ID format only: \["@0"\]/, 'preindexed subset must NEVER show out-of-subset @0');

  // 5. Empty refs: NEVER fabricates an example ID, explicitly states no graph references are available
  const empty = graph.prompt({ evidence_contract: { version: 1, mode: 'required', repo: 'o/r', refs: [] } });
  assert.doesNotMatch(empty, /Example of the ID format only:/, 'empty refs must omit example ID line');
  assert.match(empty, /No static references are available for this unit/i);

  // 6. Behavior assessment policy preserved when BEHAVIOR_ASSESSMENT node is present
  const beh = graph.prompt({
    evidence_contract: {
      version: 1, mode: 'required', repo: 'o/r',
      refs: [{ id: 'EG-beh1', kind: 'BEHAVIOR_ASSESSMENT', path: 'src/A.java', line: 10 }],
    },
  });
  assert.match(beh, /Behavior assessments apply only to the listed scope and inputs/);
  assert.match(beh, /\["EG-beh1"\]/);
});
