'use strict';
const stages=[
  ['readers','READERS',require('./readers').trace],
  ['comparisons','COMPARE',require('./compare').compare],
  ['negative_paths','NEGATIVE_PATHS',require('./negative').negative]
];
function modes(env,parent){
  const options={};
  for(const [name,key] of stages){
    const override=env['ARW_BEHAVIOR_'+key];
    const mode=!override||override==='inherit'?parent:override;
    if(!['off','shadow','review'].includes(mode))throw Error('Invalid behavior '+key);
    options[name]=mode;
  }
  return options;
}
function run(input,b){
  const config=b.config;
  if(!Object.values(config.diagnostics).some(m=>m!=='off'))return;
  const gaps=[],result={gaps,modes:{}};
  if(!input.analysis||!input.previous)gaps.push({reason:'PAIRED_ANALYSIS_UNAVAILABLE'});
  if(input.semantic?.gaps?.length)gaps.push({reason:'SEMANTIC_PARTIAL',count:input.semantic.gaps.length});
  let parent=config.mode;
  for(const [name,,analyze] of stages){
    const mode=config.diagnostics[name];
    let effective=mode;
    if(mode!=='off'){
      if(parent==='off'){
        gaps.push({stage:name,reason:'DEPENDENCY_OFF'});
        effective='off';
      }else{
        if(mode==='review'&&parent==='shadow'){
          gaps.push({stage:name,reason:'DEPENDENCY_SHADOW'});
          effective='shadow';
        }
        try{
          result[name]=analyze(input,b,config,gaps,result);
          const unknown=result[name].filter(r=>r.direction==='UNKNOWN'||r.binding==='UNKNOWN'||r.status==='UNKNOWN').length;
          if(unknown)gaps.push({stage:name,reason:'UNRESOLVED',count:unknown});
        }catch{
          gaps.push({stage:name,reason:'ANALYSIS_FAILED'});
          effective='off';
        }
      }
    }
    result.modes[name]=parent=effective;
  }
  return result;
}
function select(d,change,limit=100){
  if(!d)return;
  const rows={modes:d.modes,totals:{}};
  for(const name of ['readers','comparisons','negative_paths','gaps']){
    const list=(d[name]||[]).filter(x=>!change||name==='gaps'&&!x.change_id||x.change_id===change);
    rows[name]=list.slice(0,limit);
    rows.totals[name]=list.length;
  }
  return rows;
}
module.exports={modes,run,select};
