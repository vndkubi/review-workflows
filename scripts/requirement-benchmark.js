'use strict';
const fixtures = require('../test/fixtures/requirement-cases');
const { extractRequirements } = require('../src/lib/requirements');
const { checkMissingDimensions } = require('../src/lib/spec');
const { toolDigest, policyFiles } = require('../src/lib/freeze');
const { sha256Value, sha256, ROOT } = require('../src/lib/util');
const fs = require('node:fs');
const path = require('node:path');

async function evaluate(rows = fixtures) {
  const results = [];
  for (const row of rows) {
    const req = await extractRequirements({ ticket:'BENCH-1', blocks:[{ name:'ticket', text:'AC\n- '+row.text }] });
    const item = req.items[0];
    const domains = item?.risk_dimensions?.map(x=>x.domain) ?? (item?.risk==='normal'?[]:[item?.risk]);
    const gaps = checkMissingDimensions({},req);
    results.push({ id:row.id, split:row.split, domains,
      exact: !!item && domains.slice().sort().join()===row.domains.slice().sort().join(),
      missing: row.gap ? gaps.some(d=>d.dimension===row.gap) : null });
  }
  const scores = {};
  for (const split of ['dev','held']) {
    const s = results.filter(x=>x.split===split);
    scores[split]={ total:s.length, exact:s.filter(x=>x.exact).length,
      required_gaps:s.filter(x=>x.missing!==null).length, detected:s.filter(x=>x.missing).length,
      failures:s.filter(x=>!x.exact || x.missing===false).map(x=>x.id) };
  }
  return {scores,results};
}

function manifest() {
  const ev = require('../src/lib/eval');
  const cases = ev.loadCases();
  const { executionManifest } = require('../src/lib/freeze');
  const { git } = require('../src/lib/git');
  const execution=executionManifest();
  return { tool:toolDigest(), node:process.version, fixtures:sha256Value(fixtures),
    commit:git(ROOT,['rev-parse','HEAD']).trim(),
    runtime_settings_digest:sha256Value(execution),
    executor:execution.executor.startsWith('module:')?'custom':execution.executor,
    model:execution.model,effort:execution.effort || null,
    adapters:require('../src/lib/adapters').packsForFiles(cases.flatMap(c=>c.expected.map(e=>e.path).filter(Boolean))).map(p=>p.id),
    policy:sha256Value(policyFiles().map(p=>[path.relative(ROOT,p).split(path.sep).join('/'),sha256(fs.readFileSync(p,'utf8'))])),
    corpus:ev.corpusDigest(cases), health:ev.corpusHealth(cases),
    pins:cases.map(c=>({id:c.id,base:c.base,head:c.head,errors:c.errors.length, expected:c.expected.length, negative:c.not_expected.length, clean:!!c.clean})) };
}
if (require.main===module) evaluate().then(({scores,results})=>{
  const data = {scores, model:'NOT_RUN', calls:0};
  if(process.argv.includes('--manifest')) Object.assign(data,{manifest:manifest(),results});
  console.log(JSON.stringify(data,null,2));
});
module.exports = {evaluate,manifest};
