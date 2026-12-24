'use strict';

// Synthetic corpus only. No provider or remote operations.
function fixture(identity, put, changes = {}) {
  const contract = {
    schema_version: 1, objective: 'Giảm token', hypothesis: 'Lọc dòng trùng giảm token',
    variable: 'context', control: 'full', workload: 'diff-only', groundTruth: 'oracle-v1',
    model: 'gpt-6-luna', configuration: 'medium-v1', primary: 'tokens', minimum: 10,
    sampleRationale: 'Toàn bộ hai PR của fixture', minCases: 2, repetitions: 2,
    noise: 'paired-range', stop: 'Đủ hai lần hoặc hết ngân sách', rollback: 'Khôi phục B*',
    budget: 10000, holdout: 'validation-1', maxUses: 1, obligations: ['correctness'],
    cases: ['a', 'b'].map(x => ({ repo: 'demo/' + x, revision: x.repeat(40) })),
    ...changes
  };
  const { model, configuration, groundTruth, holdout, workload } = contract;
  const rows = [], scores = [];
  for (const arm of ['b0', 'best', 'candidate']) {
    for (const { repo, revision } of contract.cases) {
      for (let rep = 1; rep <= contract.repetitions; rep++) {
        const run = [arm, repo, revision, rep].join('/');
        rows.push({ run, arm, repo, revision, rep, tree: identity?.[arm], model, configuration,
          status: 'ok', attemptCount: 1, receipts: [{ id: run + '/1', status: 'ok',
            usage: { input_tokens: arm === 'candidate' ? 60 : 80, output_tokens: 20 } }] });
        scores.push({ run, tp: 2, fp: 1, expected: 2, covered: 3, required: 3, source: repo + '/label:1' });
      }
    }
  }
  const kind = 'simulation';
  const data = {
    kind,
    offline: put({ identity, command: 'node --test', exit: 0, passed: 2, failed: 0, source: 'suite.log:3' }),
    labels: put({ identity, groundTruth, evaluator: 'human-A', scores }),
    assurance: put({ identity, checks: contract.obligations.map(id => ({ id, status: 'PASS', source: 'checks.log:1' })) }),
    measurement: put({ identity, kind, holdout, workload, groundTruth, rows })
  };
  return { contract, data };
}

module.exports = { fixture };
