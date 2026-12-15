'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { sha256, sha256Value, writeJsonAtomic } = require('../../src/lib/util');
const { fingerprint } = require('../../src/lib/behavior/view');

function fixture({ size = 41, intent, behavior = true } = {}) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-summary-'));
  const identity = { repo: 'example/shop', pr: 7, head_sha: 'b'.repeat(40), title: 'Update refund policy' };
  const source = { head_sha: identity.head_sha, base_sha: 'a'.repeat(40), changed_files: [], reviewable: [] };
  const inputs = intent ? [{ id: 'review-items', kind: intent }] : [];
  const body = { source, project: identity.repo, execution: { assurance: 'shadow' }, inputs };
  const side = n => ({ events: Array(n).fill({}), assumptions: ['NO_INTERVENING_MUTATION'] });
  const b = {
    version: 2, repo: identity.repo, base: source.base_sha, head: source.head_sha, config: { mode: 'shadow' },
    changes: [{ id: 'X1', path: 'Refund.java', line: 22 }], execution: 'UNKNOWN',
    effective_states: [{ change_id: 'X1', base: side(1), head: side(2), status: 'MAY_CHANGE' }],
    assessments: [{ id: 'A1', change_id: 'X1', status: 'POTENTIAL_IMPACT', scope: 'PRODUCTION',
      reason: 'STATIC_DEPENDENCY', observable_ids: ['O1'], execution: 'NOT_EXECUTED' }],
    causal_paths: Array(88).fill({}), observables: Array(22).fill({}), gaps: [{ reason: 'AMBIGUOUS_MAPPING' }],
    coverage: { statuses: { POTENTIAL_IMPACT: 1 }, state_changes: 1, with_readers: 1, test_only: 0 },
  };
  if (behavior) inputs.push({ id: 'behavior-binding', sha256: sha256(fingerprint(b)) });
  const context_digest = sha256Value(body);
  const context_id = context_digest.slice(0, 16);
  const ref = { context_id, context_digest };
  const dir = path.join(runDir, 'review', 'revisions', context_id);
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(path.join(runDir, 'review', 'context.json'), ref);
  writeJsonAtomic(path.join(dir, 'context.json'), { ...body, ...ref });
  Object.assign(b, ref);
  if (behavior) writeJsonAtomic(path.join(dir, 'behavior.json'), { data: b, digest: sha256(JSON.stringify(b)) });
  const finding = {
    id: 'T1-technical-F1', title: 'Incorrect total', severity: 'P2', asis: 'old', tobe: 'new', impact: 'refund',
    confidence: 'LIKELY', category: 'defect', trigger: { given: 'order', when: 'paid', then: 'refund' },
    fix: { kind: 'not_code', reason: 'check' }, authority: { kind: 'inferred', id: 'test' },
    evidence: [{ kind: 'code', path: 'Refund.java', start_line: 22, end_line: 22, quote: 'return total;' }],
  };
  writeJsonAtomic(path.join(dir, 'packets/technical/T1.json'), { findings: [finding] });
  const validation = {
    ...ref, status: 'EXECUTED_PASS', complete: true, recommendation: 'changes_requested',
    findings: [{ ...finding, state: 'stands', votes: 1 }], jobs: [{ unit_id: 'T1', role: 'technical', status: 'EXECUTED_PASS', errors: [] }],
    usage: { calls: 1, repair_calls: 0, input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 },
    human_gate: { recorded: 'NOT_RECORDED', bound_to_current_context: false },
    gaps: [], items: [], checks: [], leads: [],
    impacts: Array.from({ length: size }, (_, i) => ({
      caller: 'C' + (i + 1), unit_id: 'T1', from: { path: 'Shop.java', symbol: 'order', line: i + 1 },
      to: { path: 'Refund.java', symbol: 'refund' }, confidence: 'exact', verdict: i === size - 1 ? 'cannot_determine' : 'compatible',
    })),
  };
  return { runDir, dir, validation, identity, b, cleanup: () => fs.rmSync(runDir, { recursive: true, force: true }) };
}

module.exports = { fixture };
