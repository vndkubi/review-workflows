'use strict';

// V1 is a fixed-corpus decision, not inference about unseen repositories.
// Every pair must meet the target. Repeats never inflate the PR count.
const { canonicalJson } = require('../../src/lib/util');
const benchmark = require('./benchmark');
const arms = ['b0', 'best', 'candidate'];
const quality = ['precision', 'recall', 'coverage'];
const names = [...quality, 'tokens'];
const known = x => typeof x === 'string' && x.trim() !== '' &&
  !/^(unknown|none|null|n\/?a|tbd|todo|missing|pending|not_run|not_measured|not_comparable|[-?]+)$/i.test(x.trim());
const natural = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => natural(n) && n > 0;
const unique = xs => Array.isArray(xs) && xs.length && xs.every(known) && new Set(xs).size === xs.length;
const pairs = (repo, revision, rep) => canonicalJson([repo, revision, rep]);

// Subtract counts before division so a 7/10 vs 6/10 pair reaches a 0.1 target.
function gain({ best, candidate }, name) {
  if (name === 'tokens') return best.tokens - candidate.tokens;
  const [a, b] = best[name].map(BigInt);
  const [x, y] = candidate[name].map(BigInt);
  return Number(x * b - a * y) / Number(y * b);
}

function validate(c) {
  if (c?.schema_version === 2) return benchmark.validate(c);
  function requireField(ok, name) {
    if (!ok) throw new Error('G01_INVALID_CONTRACT ' + name);
  }
  requireField(c?.schema_version === 1, 'schema_version');
  for (const field of ['objective', 'hypothesis', 'variable', 'control', 'workload', 'groundTruth',
    'configuration', 'sampleRationale', 'stop', 'rollback', 'holdout']) requireField(known(c[field]), field);
  requireField(known(c.model), 'model');
  requireField(names.includes(c.primary), 'primary');
  requireField(Number.isFinite(c.minimum) && c.minimum > 0 &&
    (c.primary === 'tokens' || c.minimum <= 1), 'minimum');
  requireField(c.noise === 'paired-range', 'noise');
  for (const field of ['repetitions', 'minCases', 'maxUses', 'budget']) requireField(positive(c[field]), field);
  requireField(c.repetitions >= 2 && c.minCases >= 2, 'sample');
  requireField(unique(c.obligations), 'obligations');
  requireField(Array.isArray(c.cases) && c.cases.every(x => known(x?.repo) &&
    typeof x.revision === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x.revision)) &&
    unique(c.cases.map(x => pairs(x.repo, x.revision, 0))), 'cases');
}

function evaluate(c, data, identity, read) {
  if (c?.schema_version === 2) return benchmark.evaluate(c,data,identity,read);
  const problems = new Set();
  const check = (ok, code) => { if (!ok) problems.add(code); };
  let consumed = 0;
  let verification = null;
  const result = (decision, metrics = {}) => ({ decision, reasons: [...problems], metrics, consumed, verification });
  try { validate(c); } catch {
    problems.add('G01_INVALID_CONTRACT');
    return result('INCONCLUSIVE');
  }
  check(known(identity?.id) && known(identity?.contractHash), 'G01_IDENTITY');
  check(known(identity?.b0) && known(identity?.best), 'G02_BASELINE');
  check(known(identity?.candidate), 'G03_CANDIDATE');
  check(c.cases.length >= c.minCases, 'G13_INSUFFICIENT_CASES');

  function load(key, code) {
    try {
      const ref = data?.[key];
      if (known(ref?.file) && known(ref.hash)) {
        const value = read(ref);
        if (value?.identity && canonicalJson(value.identity) === canonicalJson(identity)) return value;
        problems.add('G18_STALE_' + key.toUpperCase());
      }
    } catch {
      problems.add('G18_UNREADABLE_' + key.toUpperCase());
    }
    problems.add(code);
    return {};
  }
  const offline = load('offline', 'G07_OFFLINE');
  check(offline.exit === 0 && positive(offline.passed) && offline.failed === 0 &&
    known(offline.command) && known(offline.source), 'G07_OFFLINE');
  if (!problems.has('G07_OFFLINE')) {
    verification = { command: offline.command, passed: offline.passed, source: offline.source };
  }
  const { checks } = load('assurance', 'G10_OBLIGATIONS');
  const byId = new Map(Array.isArray(checks) ? checks.map(x => [x?.id, x]) : []);
  check(checks?.length === c.obligations.length, 'G10_OBLIGATIONS');
  for (const id of c.obligations) {
    const row = byId.get(id);
    check(row?.status === 'PASS' && known(row.source), row?.status === 'DEFERRED_DAYBREAK'
      ? 'G10_DEFERRED_DAYBREAK' : 'G10_OBLIGATIONS');
  }
  const labels = load('labels', 'G09_LABELS');
  const m = load('measurement', 'G08_MEASUREMENT');
  check(known(labels.evaluator) && labels.evaluator !== c.model, 'G09_EVALUATOR');
  check(['simulation', 'live'].includes(m.kind) && m.kind === data?.kind, 'G08_PROVENANCE');
  check(m.holdout === c.holdout && m.workload === c.workload, 'G04_DATASET');
  check(labels.groundTruth === c.groundTruth && m.groundTruth === c.groundTruth, 'G05_ORACLE');

  const scores = new Map();
  for (const s of Array.isArray(labels.scores) ? labels.scores : []) {
    if (!known(s?.run) || scores.has(s.run) || !known(s.source) ||
        !natural(s.tp) || !natural(s.fp) || !positive(s.tp + s.fp) ||
        !positive(s.expected) || s.tp > s.expected ||
        !natural(s.covered) || !positive(s.required) || s.covered > s.required) {
      problems.add('G09_INVALID_LABEL');
    } else scores.set(s.run, s);
  }
  const receipts = new Set();
  function cost(row) {
    let tokens = 0;
    const list = Array.isArray(row.receipts) ? row.receipts : [];
    check(row.status === 'ok' && positive(row.attemptCount) && list.length === row.attemptCount, 'G14_ATTEMPTS');
    for (const [index, receipt] of list.entries()) {
      check(known(receipt?.id) && !receipts.has(receipt.id) &&
        receipt.status === (index === list.length - 1 ? 'ok' : 'failed'), 'G14_RECEIPT');
      receipts.add(receipt?.id);
      const u = receipt?.usage;
      if (!natural(u?.input_tokens) || !natural(u?.output_tokens)) problems.add('G14_USAGE_UNKNOWN');
      else tokens += u.input_tokens + u.output_tokens;
    }
    consumed += tokens;
    return tokens;
  }
  const cases = new Set(c.cases.map(x => pairs(x.repo, x.revision, 0)));
  const groups = new Map();
  const rows = Array.isArray(m.rows) ? m.rows : [];
  const n = cases.size * c.repetitions;
  check(rows.length === n * arms.length, 'G14_DENOMINATOR');
  check(scores.size === n * arms.length, 'G09_LABELS');
  for (const row of rows) {
    if (!row || !arms.includes(row.arm)) {
      problems.add('G14_INVALID_ARM');
      continue;
    }
    const { arm, run, repo, revision, rep } = row;
    const tokens = cost(row);
    check(row.tree === identity?.[arm], arm === 'candidate' ? 'G03_TREE' : 'G02_TREE');
    check(row.model === c.model && row.configuration === c.configuration, 'G06_MODEL_CONFIG');
    check(cases.has(pairs(repo, revision, 0)) && positive(rep) && rep <= c.repetitions, 'G04_PAIR');
    const key = pairs(repo, revision, rep);
    if (!groups.has(key)) groups.set(key, {});
    const group = groups.get(key);
    const s = scores.get(run);
    scores.delete(run);
    check(!group[arm], 'G14_DUPLICATE_PAIR');
    if (!s) {
      problems.add('G09_UNSCORED');
      continue;
    }
    group[arm] = { precision: [s.tp, s.tp + s.fp], recall: [s.tp, s.expected],
      coverage: [s.covered, s.required], tokens, expected: s.expected, required: s.required };
  }
  check(Number.isSafeInteger(consumed) && consumed <= c.budget, 'G15_BUDGET');
  const paired = [...groups.values()];
  check(groups.size === n && paired.every(g => arms.every(a => g[a])), 'G13_INCOMPLETE_PAIRS');
  if (problems.size) return result('INCONCLUSIVE');

  const denominators = new Map();
  for (const row of rows) {
    const key = pairs(row.repo, row.revision, 0);
    const { expected, required } = groups.get(pairs(row.repo, row.revision, row.rep))[row.arm];
    const denomin = canonicalJson([expected, required]);
    check(!denominators.has(key) || denominators.get(key) === denomin, 'G05_DENOMINATORS');
    denominators.set(key, denomin);
  }
  if (problems.size) return result('INCONCLUSIVE');
  const metrics = {};
  for (const name of names) {
    const means = {};
    for (const arm of arms) means[arm] = paired.reduce((sum, g) => {
      const value = g[arm][name];
      return sum + (name === 'tokens' ? value : value[0] / value[1]);
    }, 0) / n;
    const gains = paired.map(g => gain(g, name));
    metrics[name] = { ...means, low: gains.reduce((a, b) => Math.min(a, b)),
      high: gains.reduce((a, b) => Math.max(a, b)) };
  }
  for (const name of quality) check(metrics[name].low >= 0, 'G11_REGRESSION_' + name);
  const primary = metrics[c.primary];
  check(primary.high >= c.minimum, 'G12_BELOW_MINIMUM');
  if (problems.size) return result('DISCARD', metrics);
  check(primary.low >= c.minimum, 'G13_UNCERTAIN_GAIN');
  return result(problems.size ? 'INCONCLUSIVE' : 'KEEP', metrics);
}

// Canonical rendering is also the report validator's expected byte sequence.
// Keep release status independent from subsequent authorization and push receipts.
function render({ contract: c, data, identity }, result) {
  if (c.schema_version === 2) return benchmark.render(c,data,identity,result);
  const fmt = n => String(Number(n.toFixed(6)));
  const text = s => String(s ?? 'NOT_MEASURED').replace(/[\r\n|]/g, ' ');
  const missing = result.reasons.some(r => /^G0[1-6]|^G18/.test(r)) ? 'NOT_COMPARABLE' : 'NOT_MEASURED';
  const lines = [
    '# LOOP ' + text(identity.id) + ' — ' + text(c.objective),
    '', '## Tóm tắt điều hành',
    'Vấn đề và giá trị sản phẩm — ' + text(c.objective),
    'Giả thuyết nguyên nhân — ' + text(c.hypothesis),
    'Thay đổi — ' + text(c.variable) + ' (đối chứng ' + text(c.control) + ')',
    '', '## Môi trường',
    ...arms.map(a => '- ' + a + ' — ' + text(identity[a])),
    '- Hợp đồng — ' + text(identity.contractHash),
    '- Tập — ' + text(c.holdout) + ', ' + text(c.workload) + ', ' + c.repetitions + ' lần mỗi PR',
    ...c.cases.map(x => '- ' + text(x.repo) + '@' + x.revision),
    '- Review — ' + c.model + ', cấu hình ' + text(c.configuration) + ', ' + text(data?.kind),
    '- Nhãn độc lập — ' + text(c.groundTruth) + ', xem labels',
    '', '## Chất lượng',
    '| Chỉ số | B0 | B* trước | C | Δ C−B* | Ràng buộc |', '|---|---|---|---|---|---|'
  ];
  const cumulative = [];
  for (const name of names) {
    const m = result.metrics[name];
    const rate = name !== 'tokens';
    if (!rate) lines.push('', '## Hiệu suất',
      '| Chỉ số | B0 | B* trước | C | Δ C−B* | Δ % |', '|---|---|---|---|---|---|');
    if (!m) {
      lines.push('| ' + name + ' | ' + [missing, missing, missing, missing, missing].join(' | ') + ' |');
      continue;
    }
    const value = n => rate ? fmt(n * 100) + '%' : fmt(n);
    const delta = n => rate ? fmt(n * 100) + ' pp' : fmt(n);
    const absolute = m.candidate - m.best;
    const relative = m.best === 0 ? 'N/A' : fmt(100 * absolute / m.best) + '%';
    lines.push('| ' + [name, ...arms.map(a => value(m[a])), delta(absolute),
      rate ? (m.low < 0 ? 'Giảm' : 'Không giảm') : relative].join(' | ') + ' |');
    cumulative.push('- ' + name + ' — ' + delta(m.candidate - m.b0));
  }
  const gain = result.metrics[c.primary];
  lines.push('', '## Bằng chứng',
    'Tái hiện trong checkout bằng node scripts/experiment.js compare ' + text(identity.id),
    'Kiểm thử offline — ' + (result.verification ?
      text(result.verification.command) + ' · ' + result.verification.passed + ' đạt, 0 lỗi · ' +
      text(result.verification.source) : 'Chưa xác nhận'),
    ...['offline', 'labels', 'assurance', 'measurement'].map(k =>
      '- ' + k + ' — ' + text(data?.[k]?.file) + ' @ ' + text(data?.[k]?.hash)),
    '', '## Hồi quy và bất định',
    'Trung bình đều trên từng cặp PR × lần chạy. Khoảng lợi ích quan sát của ' + c.primary +
      ' (đơn vị gốc, tỷ lệ 0–1) — ' + (gain ? '[' + fmt(gain.low) + ', ' + fmt(gain.high) + ']' : missing) +
      ', ngưỡng ' + c.minimum + '. Phạm vi chỉ gồm tập đã khóa, không suy rộng bằng khoảng tin cậy.',
    '', '## Cải thiện tích lũy C−B0', ...(cumulative.length ? cumulative : [missing]),
    '', '## Quyết định và căn cứ', result.decision + ' — ' +
      (result.reasons.join(', ') || 'Từng cặp đạt ngưỡng và giữ chất lượng.'),
    '', '## Điều kiện phát hành', 'Chưa cấp quyền. Kiểm tra gate và xác nhận việc gửi báo cáo riêng.',
    '', '## MVP tiếp theo', result.decision === 'KEEP' ? 'Xác nhận độc lập trước khi phát hành.' : text(c.rollback), '');
  return lines.join('\n');
}

module.exports = { validate, evaluate, render };
