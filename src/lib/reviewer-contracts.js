'use strict';
const {sha256Value}=require('./util');
const {declaration}=require('./reviewer-semantics');
const {isDeepStrictEqual}=require('node:util');

// Classification describes source, never the verdict. A line-only delta
// can still change language semantics, binding or downstream behavior.
function delta(decl,head,base) {
  if(!decl||!head) return 'unknown';
  if(!base) return 'no_base';
  if(decl.added) return 'added_declaration';
  if(isDeepStrictEqual(head,base)) return 'identical_file';
  if(isDeepStrictEqual(head.filter(s=>s.trim()),base.filter(s=>s.trim()))) return 'blank_lines_only';
  const old=base.join('\n');
  if(('\n'+old+'\n').includes('\n'+decl.lines.join('\n')+'\n')) return 'identical_excerpt';
  return 'inspect_diff';
}
function index(unit,sources) {
  const targets=[],seen=new Map(),ids=new Set();
  const calls=(unit.impacts||[]).map(edge=>{
    if(ids.has(edge.id)) throw Error('Duplicate caller '+edge.id);
    ids.add(edge.id);
    const {to,...rest}=edge;
    const key=sha256Value([to,edge.boundary?.ranges||null]);
    if(!seen.has(key)) {
      const head=sources.code(to.path,'reviewed'),base=sources.code(to.path,'base');
      const decl=declaration(edge,sources);
      seen.set(key,targets.length);
      targets.push({to,delta:delta(decl,head,base),baseHash:base?sha256Value(base):null,
        ...(decl?{start:decl.lo,lines:decl.lines}:{})});
    }
    const line=edge.repo?null:sources.code(edge.from.path,'reviewed')?.[edge.from.line-1]??null;
    return {edge:rest,target:seen.get(key),line};
  });
  const body={context:sources.context.context_digest,unit:unit.id,targets,calls};
  return {...body,hash:sha256Value(body)};
}
function expand(data,unit,sources) {
  if(!isDeepStrictEqual(data,index(unit,sources))) throw Error('Stale or altered contract table');
  return data.calls.map(({edge,target,line})=>({edge:{...edge,to:data.targets[target].to},line,contract:data.targets[target]}));
}
function evidence(data,unit,sources,id) {
  if(data.unit!==unit.id||data.context!==sources.context.context_digest) throw Error('Wrong table scope');
  const call=data.calls.find(c=>c.edge.id===id);
  const target=call&&data.targets[call.target];
  const edge=unit.impacts.find(c=>c.id===id);
  if(!edge||edge.repo||!target?.lines?.length||!call.line?.trim()||
     !isDeepStrictEqual(edge,{...call.edge,to:target.to})) throw Error('Unknown or ambiguous endpoints');
  const literal=(path,line,quote)=>{
    if(!quote?.trim()||sources.code(path,'reviewed')?.[line-1]!==quote) throw Error('Stale endpoint');
    return {kind:'code',revision:'reviewed',path,start_line:line,end_line:line,quote};
  };
  return [literal(edge.from.path,edge.from.line,call.line),literal(edge.to.path,target.start,target.lines[0])];
}
module.exports={index,expand,evidence};
