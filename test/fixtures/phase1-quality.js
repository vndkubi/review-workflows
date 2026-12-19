'use strict';
const fs=require('node:fs'),path=require('node:path');
const lib=name=>require('../../src/lib/'+name);
const quality=lib('quality'),work=lib('reviewer-work'),vp=lib('viewpoint-checks');
const checklist=fs.readFileSync(path.resolve(__dirname,'../../config/policies/checklist.md'),'utf8');
const line=p=>'class '+path.basename(p,'.java')+' {}';
const ev=p=>({kind:'code',path:p,start_line:1,end_line:1,quote:line(p)});
const sources={context:{context_digest:'1'.repeat(64)},code:p=>[line(p)]};
const technical=files=>({id:'T1',kind:'technical',covers:files.map(f=>'file:'+f.path),roles:['technical'],required:true,checks:[],impacts:[]});
function probe(study,mode,n,lines,variant='runtime'){
  const files=Array.from({length:n},(_,i)=>({path:'src/Order'+i+'.java',added:Math.floor(lines/n)+Number(i<lines%n),removed:0}));
  const size=lib('pr-size').prSize(files,files.map(f=>f.path));
  const t=technical(files),units=[t,...(mode==='standard'?[]:quality.plan([t],[],[],mode))];
  for(const u of units) u.study=study;
  if(size.large) lib('reviewer-boundaries').plan({units},files,{});
  const jobs=units.map(u=>{
    const group=work.expand([{kind:'w1',role:'technical',unit:u}])[0].group;
    const records=variant==='packet'&&u.quality?false:!!group;
    const required=u.covers,assigned=records?group.owners.flatMap(o=>o.keys).filter(k=>k!=='flow'):lib('validate').coverageIds(u);
    const rows=assigned.filter(id=>id.startsWith('file:')).map(id=>({kind:'file',value:{id,disposition:'reviewed',note:'Read declaration',evidence:[ev(id.slice(5))]}}));
    rows.push({kind:'flow',value:{summary:'Read the order flow in this assignment',evidence:[ev(files[0].path)]}});
    const questions=assigned.filter(k=>k.startsWith('viewpoint:')).map(id=>({id,disposition:'reviewed',note:'Class declaration only',
      evidence:id==='viewpoint:Q7'?files.flatMap(f=>[ev(f.path),{...ev(f.path),revision:'base'}]):[ev(files[0].path)]}));
    let saved;
    if(records&&questions.length){
      const dir=fs.mkdtempSync(path.join(process.env.ARW_RUNS_DIR,'record-'));
      const reopen=()=>lib('reviewer-records').open(dir,group.final,u,sources);
      const result=reopen().submit(questions.map(value=>({kind:'file',value})));
      if(result.errors.length)throw Error(JSON.stringify(result.errors));
      const recovered=reopen().records();
      saved=recovered.map(r=>r.value.id);
      rows.push(...recovered);
    }
    const {packet,errors}=lib('reviewer-assemble').assemble(u,sources,rows);
    if(!records){
      // Packet mode answers independently of any record-mode placeholders.
      packet.coverage=[...rows.filter(r=>r.kind==='file').map(r=>r.value),...questions];
      errors.splice(0,errors.length,...lib('validate').validatePacket(packet,{sources,unit:u,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]}));
    }
    const assembled=packet.coverage.map(r=>r.id);
    const audit=quality.inspect([u],errors.length?[]:[{unit_id:u.id,role:'technical',packet}],sources).rows;
    return {unit:u.id,route:records?'records':'packet',required,assigned,assembled,saved,firstError:errors[0],audit,
      lost:required.filter(id=>!assigned.includes(id)||!assembled.includes(id))};
  });
  const same=(a,b)=>JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
  return {study,mode,size,jobs,ok:jobs.every(j=>!j.firstError&&same(j.required,j.assigned)&&same(j.required,j.assembled)&&j.audit.every(r=>r.verified))};
}
function tx(kind,which,verdict='pass'){
  const p='Checkout.java',lines=['class Checkout {','a.save(item);','b.save(entry);','}'];
  if(kind==='wrapper')lines.splice(1,0,'void persistBoth() {');
  const files=[{path:p,hunks:[{lines:lines.map((text,i)=>({type:'+',text,new_line:i+1}))}]}];
  const u=technical(files),id='CK-TX-2';
  vp.assignChecks([u],files,checklist,[],{hasSpec:false});
  if(!u.checks.includes(id))throw Error('Unassigned '+id);
  u.checks=[id];
  const src={...sources,code:()=>kind==='missing'?null:lines};
  const cite=i=>({...ev(p),start_line:i+1,end_line:i+1,quote:lines[i]});
  const evidence=which==='declaration'?[cite(0)]:which==='none'?[]:lines.flatMap((l,i)=>l.includes('.save(')?[cite(i)]:[]).slice(0,which==='one'?1:2);
  if(which==='wide')evidence.splice(0,evidence.length,{...cite(0),end_line:lines.length});
  const out=lib('reviewer-assemble').assemble(u,src,[
    {kind:'flow',value:{summary:'Inspect both writes in order',evidence:[cite(0)]}},
    {kind:'file',value:{id:'file:'+p,disposition:'reviewed',note:'Class',evidence:[cite(0)]}},
    {kind:'check',value:{viewpoint:id,verdict,note:'Inspect both write sites',evidence}}
  ]);
  const expected=kind!=='missing'&&(which==='two'||verdict==='cannot_determine');
  return {kind,which,verdict,sites:u.check_sites?.[id],errors:out.errors,ok:expected===(out.errors.length===0)};
}
function matrix(){
  const cells=[],boundary=[],alternative=[],checks=[];
  for(const study of ['B7.1','B7.5.1'])for(const mode of ['standard','flow','verify','full'])for(const lines of [300,3150]){
    cells.push(probe(study,mode,30,lines));
    alternative.push(probe(study,mode,30,lines,'packet'));
  }
  for(const [n,lines] of [[60,60],[61,61],[2,2000],[2,2001]])boundary.push(probe('B7.5.1','full',n,lines));
  for(const kind of ['direct','wrapper']) {
    for(const which of ['declaration','one','two'])checks.push(tx(kind,which));
    checks.push(tx(kind,'none','cannot_determine'));
  }
  checks.push(tx('missing','two'));
  return {cells,boundary,alternative,checks};
}
module.exports={matrix,probe,tx};
