'use strict';
const {spawnSync}=require('node:child_process');
const key=r=>r.path+'\0'+r.line;
function rank(change,readers,paths,hits){
  const rows=new Map();
  function add(r,rank,binding,reason){
    if(!r.path||!r.line)return;
    const old=rows.get(key(r));
    if(!old||old.rank>rank)rows.set(key(r),{path:r.path,line:r.line,rank,binding,reason,execution:'UNKNOWN'});
  }
  const guards=new Set();
  for(const p of paths){
    if(p.change_id!==change.id)continue;
    for(const s of p.steps){
      if(s.revision!=='reviewed'||s.kind!=='CONTROLS')continue;
      guards.add(key(s));
      add(s,'R3','CANDIDATE','CONTROL_DEPENDENCY');
    }
  }
  for(const r of readers){
    if(r.change_id!==change.id)continue;
    const exact=r.binding==='EXACT';
    add(r,exact?(guards.has(key(r))?'R1':'R2'):'R3',r.binding,exact?'MATCHING_STORAGE':'FIELD_ONLY');
  }
  const field=change.field.split('.').pop(),cap=field[0].toUpperCase()+field.slice(1);
  for(const r of hits){
    const code=r.text.replace(/"(?:[^"\\]|\\.)*"|\/\/.*$/g,' ');
    if(!/\b(if|while|return|assert)\b|\?/.test(code))continue;
    const tokens=code.match(/[a-zA-Z_$][\w$]*/g)||[];
    if(tokens.some(t=>t===field||t==='get'+cap||t==='is'+cap))add(r,'R4','UNKNOWN','LEXICAL_GUARD');
  }
  const score=r=>r.reason==='FIELD_ONLY'?5:Number(r.rank[1]);
  return [...rows.values()].sort((a,b)=>score(a)-score(b)||a.path.localeCompare(b.path,'en')||a.line-b.line);
}
function search({cwd,head},changes,gaps){
  if(!changes.length)return [];
  const names=[...new Set(changes.map(c=>c.field.split('.').pop()))].sort();
  const terms=names.filter(t=>/^[a-zA-Z_$][\w$]{0,99}$/.test(t)).slice(0,32);
  if(names.length>terms.length)gaps.push({reason:'READER_SEARCH_TERMS',remaining:names.length-terms.length});
  if(!cwd||!terms.length||!/^[a-f0-9]{40,64}$/.test(head)){
    gaps.push({reason:'READER_SEARCH_UNAVAILABLE'});return [];
  }
  const args=terms.flatMap(t=>{
    const cap=t[0].toUpperCase()+t.slice(1);
    return ['-e',t,'-e','get'+cap,'-e','is'+cap];
  });
  const r=spawnSync('git',['grep','-n','-z','-I','-w','-F',...args,head,'--','*.java'],
    {cwd,encoding:'utf8',windowsHide:true,timeout:10000,maxBuffer:4194304,env:{...process.env,GIT_NO_LAZY_FETCH:'1'}});
  if(![0,1].includes(r.status)){gaps.push({reason:'READER_SEARCH_FAILED'});return [];}
  const hits=[];
  for(const item of r.stdout.split('\n')){
    if(!item.startsWith(head+':'))continue;
    const [path,n,text]=item.slice(head.length+1).split('\0');
    if(!text||!Number.isSafeInteger(+n)||text.length>2048||hits.length>=4000){
      if(!gaps.some(g=>g.reason==='READER_SEARCH_LIMIT'))gaps.push({reason:'READER_SEARCH_LIMIT'});
      continue;
    }
    hits.push({path,line:+n,text});
  }
  return hits;
}
function trace(input,b,config,gaps){
  const fields=b.changes.filter(c=>c.field&&c.head);
  const selected=fields.slice(0,config.visits);
  if(fields.length>selected.length)gaps.push({reason:'READER_CHANGE_LIMIT',remaining:fields.length-selected.length});
  const hits=search(input,selected,gaps);
  const result=[];
  for(const c of selected){
    const rows=rank(c,b.readers,b.causal_paths||[],hits);
    if(rows.length>5||!rows.length)gaps.push({change_id:c.id,reason:rows.length?'READER_TOP_FIVE':'NO_READER',remaining:Math.max(0,rows.length-5)});
    // Keep exact bindings first. Diversify uncertain locations across files.
    const seen=new Set(),primary=[],rest=[];
    for(const r of rows){
      (r.binding==='EXACT'||!seen.has(r.path)?primary:rest).push(r);
      seen.add(r.path);
    }
    for(const r of [...primary,...rest].slice(0,5))result.push({change_id:c.id,...r});
  }
  return result;
}
module.exports={trace,rank};
