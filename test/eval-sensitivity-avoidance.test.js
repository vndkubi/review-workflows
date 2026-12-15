'use strict';
// Incident ARW-Appsmith-1181:
// 1. A single finding with a broad/class-declaration quote on line 49 matched
//    all 3 labels (E1/E2/E3); dropping the line-49 quote broke 7/7 E1 hits.
// 2. Tightening graph instructions (explicit) dropped counter-evidence rate
//    from 75.7% to 28.6% and valid IDs/finding from 0.35 to 0.21.
const test = require('node:test');
const assert = require('node:assert/strict');
const evals = require('../src/lib/eval');
const { avoidanceTelemetry } = require('../scripts/quality/analysis');

test('B01: labelSensitivity preserves legacy matches while reporting anchor-only, slack-only, single-quote, context-quote, and multi-finding robustness', () => {
  assert.equal(typeof evals.labelSensitivity, 'function', 'eval.labelSensitivity must exist');

  // Appsmith-like scenario: one finding has a class declaration quote at line 49
  // plus the real bulk request quote at line 63 and path quote at line 102.
  const f1 = {
    id: 'T1-technical-F1',
    severity: 'P2',
    title: 'Bulk request skips smart substitution',
    asis: 'raw body sent',
    tobe: 'smart substitute',
    impact: 'malformed JSON',
    evidence: [
      { kind: 'input', path: 'review-items', start_line: 1, end_line: 1, quote: 'item' },
      { kind: 'code', path: 'ElasticSearchPlugin.java', start_line: 49, end_line: 49, quote: 'public class ElasticSearchPlugin {' },
      { kind: 'code', path: 'ElasticSearchPlugin.java', start_line: 63, end_line: 63, quote: 'executeBulk(body);' },
      { kind: 'code', path: 'ElasticSearchPlugin.java', start_line: 102, end_line: 102, quote: 'checkPath(url);' },
    ],
  };
  // Second finding robustly hits E2 directly with zero slack and non-context quote
  const f2 = {
    id: 'V0-technical-F1',
    severity: 'P2',
    title: 'Bulk query broken',
    asis: 'executeBulk(body)',
    tobe: 'substitute(body)',
    impact: 'broken bulk',
    evidence: [
      { kind: 'code', path: 'ElasticSearchPlugin.java', start_line: 63, end_line: 64, quote: 'executeBulk(body);' },
    ],
  };
  // Slack-only finding (matches line 200 only via LINE_SLACK=3)
  const f3 = {
    id: 'T1-technical-F2',
    severity: 'P2',
    title: 'Nearby issue',
    asis: 'a',
    tobe: 'b',
    impact: 'c',
    evidence: [
      { kind: 'code', path: 'ElasticSearchPlugin.java', start_line: 198, end_line: 198, quote: 'nearby();' },
    ],
  };
  // Anchor-only label: keyword does not match, human anchor at line 300 matches
  const f4 = {
    id: 'T1-technical-F3',
    severity: 'P2',
    title: 'Completely different wording',
    asis: 'x',
    tobe: 'y',
    impact: 'z',
    evidence: [
      { kind: 'code', path: 'ElasticSearchPlugin.java', start_line: 300, end_line: 300, quote: 'anchored();' },
    ],
  };

  const labels = [
    { id: 'E1', path: 'ElasticSearchPlugin.java', lines: [49, 49] },
    { id: 'E2', path: 'ElasticSearchPlugin.java', lines: [63, 63] },
    { id: 'E3', path: 'ElasticSearchPlugin.java', lines: [102, 102] },
    { id: 'E4', path: 'ElasticSearchPlugin.java', lines: [200, 200] },
    { id: 'E5', path: 'ElasticSearchPlugin.java', lines: [10, 10], keywords: ['never-present'], anchors: [{ path: 'ElasticSearchPlugin.java', lines: [300, 300] }] },
  ];

  // Legacy hitsLabel must stay 100% untouched
  assert.equal(evals.hitsLabel(f1, labels[0]), true);
  assert.equal(evals.hitsLabel(f3, labels[3]), true);
  assert.equal(evals.hitsLabel(f4, labels[4]), true);

  const sens = evals.labelSensitivity([f1, f2, f3, f4], labels);
  assert.equal(sens.legacy_label_hits, 5);
  assert.equal(sens.total_labels, 5);

  const byLabel = new Map(sens.labels.map((x) => [x.id, x]));
  // E1: only matched by f1 via context declaration quote at original evidence index 1 (interspersed input quote at index 0!)
  const e1 = byLabel.get('E1');
  assert.equal(e1.legacy_hit, true);
  assert.equal(e1.sensitive, true);
  assert.equal(e1.context_quote_only, true);
  const e1Pair = sens.pairs.find((p) => p.label_id === 'E1' && p.finding_id === 'T1-technical-F1');
  assert.deepEqual(e1Pair.critical_quotes, [1], 'must preserve original evidence index 1 despite non-code quote at index 0');
  assert.deepEqual(e1Pair.shared_finding_labels.sort(), ['E1', 'E2', 'E3']);

  // E2: matched by f1 AND f2; f2 hits cleanly with 1 non-context quote at slack 0 -> NOT context_quote_only and NOT slack_only
  const e2 = byLabel.get('E2');
  assert.equal(e2.zero_slack_hit, true);
  assert.equal(e2.context_quote_only, false);
  assert.equal(e2.robust_hit, true);

  // E4: matched ONLY via LINE_SLACK=3 -> zero_slack_hit false, sensitive true
  const e4 = byLabel.get('E4');
  assert.equal(e4.zero_slack_hit, false);
  assert.equal(e4.sensitive, true);
  assert.ok(e4.reasons.includes('slack_only'));

  // E5: matched ONLY via human anchor at 300 (zero slack ok!)
  const e5 = byLabel.get('E5');
  assert.equal(e5.legacy_hit, true);
  assert.equal(e5.zero_slack_hit, true);
  assert.equal(e5.anchor_only, true);

  // Distinct label count: sensitive_hits must never exceed legacy_label_hits
  assert.ok(sens.sensitive_hits <= sens.legacy_label_hits);
  assert.equal(sens.sensitive_hits, sens.labels.filter((l) => l.sensitive).length);
});

test('B02: avoidanceTelemetry computes exact denominators, stratifies candidate_count=0 vs >0, separates accepted vs visible, and splits retry costs without inferring missing usage', () => {
  assert.equal(typeof avoidanceTelemetry, 'function', 'avoidanceTelemetry must exist');

  const unitRequired = {
    id: 'T1',
    evidence_contract: {
      mode: 'required',
      repo: 'x/y',
      refs: [
        { id: 'EG-1', path: 'a.js', line: 10 },
        { id: 'EG-2', path: 'a.js', line: 20 },
      ],
    },
  };
  const unitOff = { id: 'T2', evidence_contract: { mode: 'off', repo: 'x/y', refs: [] } };
  const units = new Map([['T1', unitRequired], ['T2', unitOff]]);

  const packets = [
    {
      unit_id: 'T1',
      role: 'technical',
      item_verdicts: [{ item: 'I1', verdict: 'cannot_determine' }, { item: 'I2', verdict: 'pass' }],
      viewpoint_verdicts: [{ viewpoint: 'CK-1', verdict: 'cannot_determine' }],
      impact_verdicts: [],
      findings: [
        {
          id: 'T1-technical-F1',
          evidence: [
            { kind: 'code', path: 'a.js', start_line: 10, end_line: 10, quote: 'x' },
            { kind: 'code', path: 'a.js', start_line: 20, end_line: 20, quote: 'x2' },
          ],
          evidence_links: {
            sources: [{ evidence_index: 0, role: 'trigger' }, { evidence_index: 1, role: 'counter' }],
            supports: ['EG-1'],
            counter_evidence: ['EG-2'],
            graph_status: 'LINKED',
            limitations: [],
          },
        },
        {
          id: 'T1-technical-F2',
          evidence: [{ kind: 'code', path: 'a.js', start_line: 50, end_line: 50, quote: 'y' }], // candidate_count = 0
          evidence_links: {
            sources: [{ evidence_index: 0, role: 'counter' }],
            supports: [],
            counter_evidence: [],
            graph_status: 'UNAVAILABLE',
            limitations: ['no graph node'],
          },
        },
      ],
    },
    {
      unit_id: 'T2',
      role: 'technical',
      item_verdicts: [],
      viewpoint_verdicts: [],
      impact_verdicts: [],
      findings: [{ id: 'T2-technical-F1', evidence: [{ kind: 'code', path: 'b.js', start_line: 1, end_line: 1, quote: 'z' }] }],
    },
  ];
  // Only F1 and T2-F1 are visible (F2 was withdrawn -> tests survivorship bias separation!)
  const visible = new Set(['T1-technical-F1', 'T2-technical-F1']);
  const jobs = [
    { attempt: 1, mode: 'full', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } },
    { attempt: 2, mode: 'repair', usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 50 } },
    { attempt: 2, mode: 'resume', transport_retry: true, usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 20 } },
    { attempt: 3, mode: 'fresh', usage: { input_tokens: 800, cached_input_tokens: 0, output_tokens: 80 } },
    { attempt: 4, mode: 'repair', usage: {} }, // missing usage -> must mark incomplete, NOT zero!
  ];

  const stats = avoidanceTelemetry({ packets, units, visible, jobs });
  // Accepted scope: 2 findings in applicable contract (T1), 1 in off (T2 excluded from links_coverage denominator)
  assert.equal(stats.accepted.findings_in_contract, 2);
  assert.equal(stats.accepted.links_coverage, 1);
  assert.equal(stats.accepted.empty_graph_rate, 0.5);
  assert.equal(stats.accepted.counter_evidence_rate, 1); // F1 has counter ID & counter source, F2 has counter source role
  assert.equal(stats.accepted.counter_graph_rate, 0.5);
  assert.equal(stats.accepted.counter_source_rate, 1);
  assert.equal(stats.accepted.valid_graph_ids_per_finding.support, 0.5);
  assert.equal(stats.accepted.valid_graph_ids_per_finding.counter, 0.5);
  assert.equal(stats.accepted.by_candidates.eq_0.findings, 1);
  assert.equal(stats.accepted.by_candidates.gt_0.findings, 1);
  // Visible scope: only F1 in contract -> empty_graph_rate = 0 (proves accepted vs visible separation!)
  assert.equal(stats.visible.findings_in_contract, 1);
  assert.equal(stats.visible.empty_graph_rate, 0);
  // Verdicts cannot_determine_rate
  assert.equal(stats.verdicts.item.cannot_determine_rate, 0.5);
  assert.equal(stats.verdicts.viewpoint.cannot_determine_rate, 1);
  assert.equal(stats.verdicts.impact.cannot_determine_rate, null, 'zero denominator must be null');
  assert.equal(stats.verdicts.overall.cannot_determine_rate, 2 / 3);
  // Retry costs separated cleanly + missing usage flagged
  assert.equal(stats.retries.repair_calls, 2);
  assert.equal(stats.retries.fresh_rewrite_calls, 1);
  assert.equal(stats.retries.transport_recovery_calls, 1);
  assert.equal(stats.retries.incomplete_usage_calls, 1);
  assert.equal(stats.retries.repair_input_tokens, null, 'missing usage on a repair call makes sum unknown (null), not 500');
  assert.equal(stats.retries.fresh_rewrite_input_tokens, 800);
  assert.equal(stats.retries.transport_recovery_input_tokens, 300);

  // Raw/empty case must return null denominators, never 0
  const empty = avoidanceTelemetry({ packets: [], units: new Map(), visible: new Set(), jobs: [] });
  assert.equal(empty.accepted.links_coverage, null);
  assert.equal(empty.accepted.empty_graph_rate, null);
  assert.equal(empty.accepted.counter_evidence_rate, null);
  assert.equal(empty.verdicts.overall.cannot_determine_rate, null);
});

test('B03: report pipeline counts adjudicated_root_hits from human_root (1 visible TP + 1 duplicate + 1 withdrawn => 1) and renders recall_audit & avoidance in final-report.md', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { build, writeReports } = require('../scripts/quality/report');
  const entries = [{ corpus: 'main', id: 'c1', diff: 'd1', confirmed: {}, labels: [{ id: 'E1' }] }];
  const row = {
    corpus: 'main', run: 'r1', case_id: 'c1', repeat: 1, status: 'ELIGIBLE', accounting: 'MATCHED',
    base: 'a'.repeat(40), head: 'b'.repeat(40), diff: 'd1', labels_hash: 'lh', tool: 't', executor: 'codex',
    model: 'gpt-6-luna', effort: 'high', workload: 'diff', config: 'multi-agent', quality: 'standard',
    cost: { calls: 1, input_tokens: 100, cached_input_tokens: 50, uncached_input_tokens: 50, output_tokens: 10 },
    wall_ms: 1000, stages: {}, risk: [], reuse: {}, coverage: { unassigned: 0 }, alignment: [], replan: null,
    labels: [{ id: 'E1', found: true, by: ['F1', 'F2'] }],
    sensitivity: { total_labels: 1, legacy_label_hits: 1, sensitive_hits: 1, robust_hits: 0, labels: [], pairs: [] },
    avoidance: avoidanceTelemetry({ packets: [], units: new Map(), visible: new Set(), jobs: [] }),
    findings: [
      { id: 'F1', stage: 'technical', severity: 'P2', visible: true, state: 'stands', evidence: 'VERIFIED', decision: 'CONFIRMED_TP', human_root: 'R1', labels: ['E1'], fingerprint: 'fp1' },
      { id: 'F2', stage: 'free', severity: 'P2', visible: true, state: 'stands', evidence: 'VERIFIED', decision: 'CONFIRMED_TP', human_root: 'R1', labels: ['E1'], fingerprint: 'fp2' },
      { id: 'F3', stage: 'flow', severity: 'P2', visible: false, state: 'withdrawn', evidence: 'VERIFIED', decision: 'CONFIRMED_TP', human_root: 'R2', labels: [], fingerprint: 'fp3' },
    ],
  };
  const manifest = { id: 'm1', cards: [{ corpus: 'main' }], problems: [], adjudications: { count: 3 } };
  const result = build({ entries, rows: [row], manifest });
  assert.equal(result.summary.corpora.main.recall_audit.legacy_label_hits, 1);
  assert.equal(result.summary.corpora.main.recall_audit.sensitive_hits, 1);
  assert.equal(result.summary.corpora.main.recall_audit.adjudicated_root_hits, 1, 'must count 1 distinct visible VERIFIED CONFIRMED_TP human_root');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-b03-out-'));
  const blind = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-b03-blind-'));
  try {
    writeReports(out, blind, 'all', { manifest, rows: [row] }, result);
    const md = fs.readFileSync(path.join(out, 'final-report.md'), 'utf8');
    assert.match(md, /legacy_label_hits|Nhãn nhạy cảm|adjudicated_root_hits|sensitive/i);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
    fs.rmSync(blind, { recursive: true, force: true });
  }
});

test('B04: retry accounting separates logical_mode from transport_mode so context_recovery in targeted repair is never counted as a fresh full rewrite', () => {
  const jobs = [
    { attempt: 1, mode: 'full', logical_mode: 'full', transport_mode: 'initial', usage: { input_tokens: 1000 } },
    { attempt: 2, mode: 'context_overflow', logical_mode: 'repair', transport_mode: 'context_recovery', usage: { input_tokens: 10 } },
    { attempt: 2, mode: 'fresh', logical_mode: 'repair', transport_mode: 'context_recovery', transport_retry: true, completion_mode: 'targeted', usage: { input_tokens: 500 } },
    { attempt: 2, mode: 'resume', logical_mode: 'repair', transport_mode: 'resume', transport_retry: true, usage: { input_tokens: 200 } },
    { attempt: 3, mode: 'fresh', logical_mode: 'fresh', transport_mode: 'initial', usage: { input_tokens: 700 } },
  ];
  const stats = avoidanceTelemetry({ packets: [], units: new Map(), visible: new Set(), jobs });
  assert.equal(stats.retries.fresh_rewrite_calls, 1, 'only genuine logical_mode=fresh counts as fresh rewrite');
  assert.equal(stats.retries.fresh_rewrite_input_tokens, 700);
  assert.equal(stats.retries.transport_recovery_calls, 3);
  assert.equal(stats.retries.transport_recovery_input_tokens, 710);
  // Also verify legacy receipts without logical_mode: mode='fresh' + transport_retry=true is transport, NOT logical fresh rewrite
  const legacy = avoidanceTelemetry({
    packets: [], units: new Map(), visible: new Set(),
    jobs: [
      { attempt: 2, mode: 'context_overflow', usage: { input_tokens: 10 } },
      { attempt: 2, mode: 'fresh', transport_retry: true, completion_mode: 'targeted', usage: { input_tokens: 500 } },
    ],
  });
  assert.equal(legacy.retries.fresh_rewrite_calls, 0);
  assert.equal(legacy.retries.transport_recovery_calls, 2);
});
