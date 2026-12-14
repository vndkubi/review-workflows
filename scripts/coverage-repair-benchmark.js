'use strict';
// Offline only. Run the same fixtures before and after a driver change.
const fs = require('node:fs');
const path = require('node:path');
const {isDeepStrictEqual: equal} = require('node:util');
const {tmpDir,coverageIdsOf} = require('../test/helpers');
const root = tmpDir('arw-coverage-bench-');
Object.assign(process.env,{ARW_RUNS_DIR:root,ARW_ENV_FILE:path.join(root,'empty.env'),
  ARW_EXECUTOR:'codex',CODEX_OUTPUT_SCHEMA:'0',ARW_PACKET_COMPLETION:'targeted',ARW_REPAIR_ATTEMPTS:'2'});
const {repairCase} = require('../test/fixtures/coverage-repair');

async function benchmark() {
  const totals = {cases:0,repairs:0,mismatches:0,extraIds:0,promptBytes:0,templateBytes:0,
    exactPackets:0,lostFindings:0,lostRows:0,changedEvidence:0,invalidTrials:0,invalidAccepted:0,calls:0};
  for (const size of [2,5,10,25]) {
    // Include missing rows alone, fields alone, mixed omissions and rejected patches.
    const cases = [[1,false],[size,false],[0,true],[1,true],[size,true],
      ...['existing','outside','quote'].map(kind=>[1,true,kind])];
    if (size>2) cases.push([2,false],[2,true]);
    for (const [missing,field,invalid] of cases) {
      const dir = path.join(root,String(++totals.cases));
      fs.mkdirSync(dir);
      const {calls,result,expected,receipts,patch} = await repairCase(dir,size,missing,field,invalid);
      totals.calls += calls.length;
      if (invalid) {
        totals.invalidTrials++;
        if (!receipts[1]?.errors?.length || calls.length!==3) totals.invalidAccepted++;
      }
      const actual = result.value;
      if (equal(actual,expected)) totals.exactPackets++;
      totals.lostFindings += expected.findings.filter(f=>!actual?.findings.some(a=>a.id===f.id)).length;
      for (const row of expected.coverage) {
        const found = actual?.coverage.find(r=>r.id===row.id);
        if (!found) totals.lostRows++;
        else if (!equal(found.evidence,row.evidence)) totals.changedEvidence++;
      }
      for (const {prompt} of calls.slice(1)) {
        const text = prompt.split('\n').at(-1);
        const template = JSON.parse(text);
        totals.repairs++;
        totals.promptBytes += Buffer.byteLength(prompt);
        totals.templateBytes += Buffer.byteLength(text);
        const requested = coverageIdsOf(prompt);
        const ids = patch.coverage?.map(r=>r.id);
        // Field-only patches use the full list as context and return no rows.
        if (!equal(template.coverage?.map(r=>r.id),ids) ||
            !equal(template.changes?.map(c=>c.path),patch.changes?.map(c=>c.path)) ||
            (missing && !equal(requested,ids))) totals.mismatches++;
        if (missing) totals.extraIds += requested.filter(id=>!ids.includes(id)).length;
      }
    }
  }
  console.log(JSON.stringify(totals,null,2));
  if (totals.mismatches || totals.exactPackets!==totals.cases || totals.invalidAccepted ||
      totals.repairs!==totals.cases+totals.invalidTrials) process.exitCode = 1;
}

benchmark().finally(()=>fs.rmSync(root,{recursive:true,force:true}));
