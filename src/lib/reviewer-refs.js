'use strict';
// Draft transport only. The stored schema, checkpoints, findings and
// validator always see full literal evidence. Aliases apply to metadata.
const {sha256Value}=require('./util');
function view(unit,digest,starts) {
  const paths=[],aliases=new Map(),refs=new Map();
  function alias(path) {
    if(!aliases.has(path)) aliases.set(path,'P'+paths.push(path));
    return aliases.get(path);
  }
  const groups=unit.chunks.map(g=>({...g,paths:g.paths.map(alias),
    sites:g.sites?.map(s=>({...s,path:alias(s.path)}))}));
  const callers=(unit.impacts||[]).map(c=>({...c,from:{...c.from,path:alias(c.from.path)},to:{...c.to,path:alias(c.to.path)}}));
  const rows=starts.map(s=>{
    const {path,revision,line,text}=s;
    // Keep both halves of the opaque draft ID. A long decimal run in a
    // generated label can otherwise be mistaken for payment data.
    const key=sha256Value([digest,unit.id,'technical',s]);
    const ref='E'+key.slice(0,8)+'x'+key.slice(8,16);
    if(refs.has(ref)) throw Error('Duplicate excerpt reference');
    refs.set(ref,s);
    return {...s,path:alias(path),ref};
  });
  return {unit,refs,paths,groups,callers,starts:rows};
}

function prepare(dir,ctx,unit) {
  const saved=require('./reviewer-checkpoints').own(dir,ctx,unit);
  const raw=require('./freeze').readInput(dir,ctx,'reviewer-excerpts');
  const starts=(raw && JSON.parse(raw)[unit.id] || []).filter(s=>!saved.some(d=>d.chunk===s.chunk));
  return view(unit,ctx.context_digest,starts);
}

function decode(packet,table,sources,quarantine=null) {
  let count=0;
  for(const key of ['coverage','impact_verdicts']) {
    if(!Array.isArray(packet?.[key])) continue;
    for(const [index,row] of packet[key].entries()) {
      if(!Array.isArray(row?.evidence)) continue;
      const rejected=new Set();
      row.evidence=row.evidence.map((id,position)=>{
        if(typeof id!=='string') return id;
        const s=table.refs.get(id);
        const caller=key==='impact_verdicts' && table.unit.impacts?.find(c=>c.id===row.caller);
        const matches=s && (key==='coverage' ?
          !s.caller && row.id==='file:'+s.path :
          caller && (s.caller ? s.caller===caller.id && !caller.repo && caller.from.path===s.path &&
            caller.from.line===s.line : caller.to.path===s.path && s.revision==='reviewed'));
        if(!matches || !s.text.trim() || sources.code(s.path,s.revision)?.[s.line-1]!==s.text) {
          if(!quarantine) throw Error('Unknown, misplaced or stale excerpt reference');
          quarantine.push({key,index,position});
          rejected.add(position);
          return id;
        }
        count++;
        return {kind:'code',path:s.path,revision:s.revision,start_line:s.line,end_line:s.line,quote:s.text};
      }).filter((_,i)=>!rejected.has(i));
    }
  }
  return count;
}

function allow(schema) {
  for(const name of ['coverage','impactVerdict']) {
    const field=schema.$defs[name].properties;
    field.evidence={type:'array',items:{anyOf:[{$ref:'#/$defs/verdictEvidence'},{type:'string',pattern:'^E[0-9a-f]{8}x[0-9a-f]{8}$'}]}};
  }
}
// Private probe only. A caller must quarantine every affected row before use.
function decodeRows(packet,table,sources) {
  const invalid=[];
  return {count:decode(packet,table,sources,invalid),invalid};
}
module.exports={view,prepare,decode,decodeRows,allow};
