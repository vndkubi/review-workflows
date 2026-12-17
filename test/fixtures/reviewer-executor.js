'use strict';
const fake = require('./fake-review-executor');
module.exports = async opts => {
  const p = opts.prompt;
  if (process.env.ARW_TEST_REPLY === 'hang') return new Promise(() => setInterval(() => {}, 1000));
  if (process.env.ARW_TEST_REPLY === 'invalid' ||
      (process.env.ARW_TEST_REPLY === 'mixed' && opts.reviewLabel === 'V0-technical')) return { ok: true, output: '{', elapsed_ms: 1 };
  if (!p.includes('JOB: coordinator synthesis')) {
    const res = await fake(opts);
    if (!res.ok || process.env.ARW_TEST_REPLY === 'unresolved') return res;
    if (process.env.ARW_TEST_REPLY === 'ledger-busy' && opts.reviewLabel === 'V0-technical') {
      // Simulate a long call returning over the soft cap, then a Windows
      // sharing violation just as the next job records the budget stop.
      res.usage = {input_tokens:60000, output_tokens:5};
      const fs = require('node:fs');
      const rename = fs.renameSync;
      fs.renameSync = (from,to) => {
        if (to.endsWith('ledger.json') && JSON.parse(fs.readFileSync(from,'utf8')).stop) {
          fs.renameSync = rename;
          console.error('Fixture ledger sharing violation');
          throw Object.assign(Error('fixture EPERM'),{code:'EPERM'});
        }
        return rename(from,to);
      };
    }
    const packet = JSON.parse(res.output);
    for (const row of packet.viewpoint_verdicts || []) {
      row.verdict = 'pass';
      row.note = 'Checked the fixture constant against the expected price of 2';
      row.evidence = [{ kind: 'code', path: 'price.js', start_line: 1, end_line: 1, quote: 'export const price = 2;' }];
    }
    return { ...res, output: JSON.stringify(packet) };
  }
  return { ok: true, elapsed_ms: 1, output: JSON.stringify({
    schema_version: '1.0', context_digest: 'x', role: 'coordinator', packet_refs: [], aliases: [],
    overview: [{ flow: 'Pricing', change: 'Price changed', finding_ids: [], evidence: [
      { kind: 'code', path: 'price.js', start_line: 1, end_line: 1, quote: 'export const price = 2;' }] }],
    unverified: [], recommendation: p.match(/recommendation computed by the runtime \(copy it\): "(\w+)"/)[1],
  }) };
};
