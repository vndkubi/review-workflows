'use strict';
// Compare observations supplied by a human or a separate trusted runner.
// These are unverified candidates. Never import a model's own pass verdict.
const fs=require('node:fs');
const {sha256Value}=require('../src/lib/util');
const {compare}=require('../src/lib/invariant-observations');
const {validateAgainst}=require('../src/lib/schema');
function inspect(artifact,bundle) {
  const errors=validateAgainst('implementation-handoff',artifact);
  if(errors.length) throw Error(errors.join('; '));
  if (!artifact.source_revision || artifact.readiness==='STALE' ||
      sha256Value(artifact.oracle)!==artifact.oracle_digest || artifact.oracle_digest!==bundle.oracle_digest ||
      artifact.source_revision!==bundle.base || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(bundle.head))
    throw Error('Stale oracle or source');
  const rules=new Map(artifact.oracle.invariants.map(r=>[r.id,r]));
  const observations=new Map();
  for (const row of bundle.observations) {
    if(!rules.has(row.id) || observations.has(row.id)) throw Error('Invalid observation reference');
    observations.set(row.id,row);
  }
  return {verification:'UNVERIFIED',base:bundle.base,head:bundle.head,oracle_digest:bundle.oracle_digest,
    results:[...rules].map(([id,rule])=>{
      const pair=observations.get(id);
      return {id,...compare(rule,pair?.base,pair?.head)};
    })};
}
if(require.main===module) {
  const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
  console.log(JSON.stringify(inspect(read(process.argv[2]),read(process.argv[3])),null,2));
}
module.exports={inspect};
