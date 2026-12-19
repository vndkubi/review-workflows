'use strict';
// Offline only. Pass a new output file and optionally the frozen P0.5 directory.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-p1-'));
Object.assign(process.env,{ARW_RUNS_DIR:root,ARW_LARGE_PR_FILES:'60',ARW_LARGE_PR_LINES:'2000'});
delete process.env.ARW_UNIT_CHECKS;
const {matrix}=require('../test/fixtures/phase1-quality');
const {dataCases}=require('../test/fixtures/phase1-data');
const {sha256Value}=require('../src/lib/util');
function projection(dir){
  const read=file=>JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'));
  const inputs=read('A/inputs.json'),cards=read('cards.json'),index=read('restricted/index.json');
  return Object.entries(index).map(([name,id])=>{
    const input=inputs[id],card=cards[id],out=require('../src/lib/assurance').project(input);
    const f=out.changes.find(c=>c.path===card.module);
    const spec=card.source.startsWith('SPEC/');
    const expectedAdapter=card.module.endsWith('.java')?'java':'typescript';
    const match=f?.adapter===expectedAdapter&&f.units.includes('T1')&&card.revisions.some(r=>r.endsWith('@'+input.context.source.base_sha+'..'+input.context.source.head_sha))&&
      out.context_digest===input.context.context_digest&&spec===(out.workload==='approved-spec')&&
      out.obligations.some(o=>o.id==='PRJ-CASE-1'&&o.unit==='T1'&&o.gap===(input.validation.checks[0].verdict==='cannot_determine'))&&
      out.security.assessment==='NOT_RUN'&&out.items.every(i=>!spec||i.authority==='APPROVED');
    const c=out.capabilities;
    const limits=c?.behavior==='UNKNOWN'&&c.access==='UNKNOWN'&&c.execution==='NOT_ASSESSED'&&
      c.revision.base===input.context.source.base_sha&&c.revision.head===input.context.source.head_sha&&
      c.missing.length===4&&!c.unsupported.length;
    return {name,id,hash:sha256Value([input,card]),adapter:f?.adapter,source:card.source,
      workload:out.workload,metadata:!!match,limits,capabilities:c||'UNKNOWN',security:out.security.assessment};
  });
}
async function main(){
  const output={node:process.version,quality:matrix(),data:await dataCases(),
    mv:process.argv[3]?projection(process.argv[3]):[]};
  fs.writeFileSync(process.argv[2],JSON.stringify(output,null,2),{flag:'wx'});
  for(const [key,rows] of Object.entries({...output.quality,data:output.data,mv:output.mv}))
    console.log(key,rows.filter(r=>r.ok||r.metadata).length,rows.length);
}
main().finally(()=>fs.rmSync(root,{recursive:true,force:true}));
