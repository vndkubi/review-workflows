'use strict';
// Offline paired decisions. No source checkout, model, customer data or network.
// Runtime root may point to a frozen baseline. Use the same fixtures on both.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {scenario}=require('../test/fixtures/phase2');
function measure(root=path.resolve(__dirname,'..')){
  const lib=n=>require(path.join(path.resolve(root),'src/lib',n));
  const val=lib('validate'),repair=lib('packet-completion'),json=lib('json-recovery'),util=lib('util');
  const rows=[];
  for(const spec of [true,false])for(const positive of [true,false]){
    const check=(id,run)=>{
      const accepted=run();
      rows.push({id,spec,positive,accepted,ok:accepted===positive});
    };
    const succeeds=fn=>{try{fn();return true;}catch{return false;}};
    const c=scenario('boundary','risk',spec,{language:spec?'java':'ts'});
    const {unit,sources,plan,parsed}=c,ctx=sources.context;
    lib('consequences').attach([unit],parsed,{scenarios:[plan],rules:[]},
      {head_sha:ctx.source.head_sha,approved:spec,specDigest:plan.spec_digest});
    const sample=()=>structuredClone(c.answer(unit.obligations[0].id));
    const valid=p=>!val.validatePacket(p,{unit,sources,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]}).length;
    if(!valid(sample()))throw Error('Invalid control');
    check('M01',()=>succeeds(()=>util.parseModelJson(positive?'{"s":"}]}"}':'{"s":"}]}","\\u0073":2}')));
    check('M02',()=>{
      const s=JSON.stringify(sample()),r=json.recover(positive?s+'}':s.replace(',"coverage"', '},"coverage"'));
      return !!r&&valid(r.value);
    });
    check('M03',()=>{
      const p=sample();if(!positive)p.hypothesis_verdicts[0].evidence[1].end_line++;return valid(p);
    });
    check('M04',()=>{
      const p=sample();if(!positive)p.hypothesis_verdicts[0].checks.push({...p.hypothesis_verdicts[0].checks[1],id:'rounding'});
      return valid(p);
    });
    check('M05',()=>!repair.claimIntegrity(sample().findings,positive?sample().findings:[],{idPrefix:unit.id+'-technical-F'}).warnings.length);
    check('M06',()=>{
      const p=sample(),ev=p.coverage[0].evidence[0];
      const u={...unit,impacts:[{id:'C1',from:{path:ev.path,line:4},to:{path:ev.path}}]};
      p.impact_verdicts=[{caller:'C1',verdict:'compatible',note:'Call matches the declared contract.',evidence:positive?[ev]:[]}];
      return !val.validatePacket(p,{unit:u,sources,role:'technical',items:[],requirements:null,expectedDependencyRefs:[]}).length;
    });
    check('M07',()=>{
      const p=sample();if(!positive)p.findings=[];
      return valid(p);
    });
    check('M08',()=>{
      const p=sample(),ev=p.hypothesis_verdicts[0].evidence[0];
      if(!positive){if(spec)ev.path='intent';else ev.revision='reviewed';}return valid(p);
    });
    check('M09',()=>{
      const p=sample(),job={unit,packetRole:'technical'};
      const {summary,recommendation}=p;
      delete p.summary;delete p.recommendation;
      const target=(packet,key)=>({packet,paths:[key],missing:[],hash:util.sha256Value([ctx.context_digest,unit.id,'technical',packet])});
      const patch=(path,value)=>({changes:[{path,value}]});
      const first=target(p,'/summary');
      const next=repair.merge(first,patch('/summary',summary),ctx,job);
      const t=target(next,'/recommendation');
      if(!positive)t.hash=first.hash;
      return succeeds(()=>{if(!valid(repair.merge(t,patch('/recommendation',recommendation),ctx,job)))throw Error('invalid packet');});
    });
    check('M10',()=>{
      const cp=lib('reviewer-checkpoints'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'phase21-'));
      try{
        const p=sample(),data={chunk:'g1',coverage:p.coverage,concerns:[]};
        const owner={...unit,chunks:[{id:'g1',paths:[p.coverage[0].id.slice(5)]}]};
        cp.save(dir,ctx.context_digest,owner,sources,data);cp.save(dir,ctx.context_digest,owner,sources,data);
        return succeeds(()=>{if(cp.read(dir,positive?ctx.context_digest:'changed').length!==1)throw Error('duplicate');});
      }finally{fs.rmSync(dir,{recursive:true,force:true});}
    });
    check('M11',()=>{
      const p=sample(),pUnit={unit_id:unit.id,role:'technical',packet:p};
      const out=lib('outcome').computeOutcome({packets:positive?[pUnit]:[],jobs:[],units:[unit],clusters:[],items:[],rebuttals:new Map(),sources});
      return !out.gaps.some(g=>g.includes(unit.obligations[0].id));
    });
    // Classification only; transport retry boundaries are integration tests.
    check('M12',()=>lib('codex').classifyError(positive?'network error: connection reset':'You have hit your usage limit')==='network');
  }
  return {count:rows.length,passed:rows.filter(r=>r.ok).length,failures:rows.filter(r=>!r.ok),rows};
}
if(require.main===module){
  const {count,passed,failures}=measure(process.argv[2]);
  console.log(JSON.stringify({count,passed,failures}));
  if(failures.length)process.exitCode=1;
}
module.exports={measure};
