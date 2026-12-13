'use strict';
// Local, read-only evidence inventory. External assertions are never approvals.
// Usage: node scripts/assessment-evidence.js <pinned-scope.json> <evidence.json>
const fs=require('node:fs');
const {sha256Value}=require('../src/lib/util');
const {redactSecrets}=require('../src/lib/guard');
const code=/^[a-zA-Z0-9_.:-]{1,120}$/;
const hash=/^[a-f0-9]{64}$/;
const revision=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const profiles={
  generic:['authorization','sensitive_data','integrity','recovery','audit'],
  web:['authentication','session','tenant_isolation','input_validation']
};
function requireValue(ok,message) {
  if (!ok) throw Error(message);
}
function identifier(s) {
  requireValue(typeof s==='string' && code.test(s) && !redactSecrets(s).redactions.length,'invalid or sensitive reference');
  return s;
}
function inventory(scope,records) {
  requireValue(['generic','web'].includes(scope.profile) && revision.test(scope.revision),'invalid scope');
  const controls = [...profiles.generic,...(scope.profile==='web'?profiles.web:[])];
  const expected = sha256Value(scope);
  const seen = new Set();
  const rows = new Map(controls.map(c=>[c,[]]));
  for (const r of records) {
    requireValue(rows.has(r.control) && hash.test(r.scope_digest) && revision.test(r.revision),'invalid control or binding');
    requireValue(['static','test','assessment','retest'].includes(r.kind),'invalid evidence kind');
    requireValue(['reported_pass','reported_fail','unavailable','failed','not_run'].includes(r.result),'invalid result');
    const external=['assessment','retest'].includes(r.kind);
    const ref = {
      id:identifier(r.id), kind:r.kind, result:r.result,
      current:r.revision===scope.revision && r.scope_digest===expected,
      tool:identifier(r.tool),version:identifier(r.version),
      report:identifier(r.report),owner:identifier(r.owner)
    };
    if (external) ref.authorization=identifier(r.authorization);
    if (r.kind==='retest') ref.remediation=identifier(r.remediation);
    requireValue(hash.test(r.configuration_digest),'missing configuration digest');
    ref.configuration_digest=r.configuration_digest;
    requireValue(!seen.has(ref.id),'duplicate evidence id');
    seen.add(ref.id);
    rows.get(r.control).push(ref);
  }
  return {scope_digest:expected,revision:scope.revision,profile:scope.profile,controls:controls.map(control=>{
    const evidence=rows.get(control);
    const current=evidence.filter(e=>e.current);
    const status = current.some(e=>e.result==='reported_fail') ? 'CONTRADICTED' :
      current.some(e=>e.result==='reported_pass') ? 'PARTIAL' :
      evidence.length && !current.length ? 'STALE' : 'UNKNOWN';
    return {control,status,evidence};
  })};
}
if (require.main===module) {
  const input=process.argv.slice(2);
  if(input.length!==2) throw Error('supply scope.json and evidence.json');
  const [scope,records]=input.map(p=>JSON.parse(fs.readFileSync(p,'utf8')));
  console.log(JSON.stringify(inventory(scope,records),null,2));
}
module.exports={inventory};
