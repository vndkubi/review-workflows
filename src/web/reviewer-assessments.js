'use strict';
// Local annotations live outside the sealed review. They are never gates,
// published comments or rejection memory.
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {readJsonIfExists,writeJsonAtomic,sha256Value,nowIso}=require('../lib/util');
const {bodyHash}=require('../lib/feedback');
const {httpError}=require('./data');

const labels=['Confirmed','False positive','Valid suggestion','Duplicate','Pre-existing','Needs evidence'];
const location=(root,binding)=>path.join(root,'review-assessments',sha256Value(binding)+'.json');
const bindingOf=({repo,pr,head,id,digest})=>({repo,pr,head,id,digest});
const text=(v,max)=>typeof v==='string' && v.length<=max;
const conflict=()=>httpError(409,'This review or its feedback has changed. Reload before editing.');

function read(root,row) {
  const binding=bindingOf(row);
  if (!binding.digest || !binding.head || !binding.id) throw conflict();
  const hashes=new Map(row.findings.map(f=>[f.id,sha256Value(f)]));
  const data=readJsonIfExists(location(root,binding),{binding,entries:[],missed:[]});
  if (sha256Value(data.binding)!==sha256Value(binding) || !Array.isArray(data.entries) || !Array.isArray(data.missed) ||
      data.entries.some(e=>!hashes.has(e.id) || hashes.get(e.id)!==e.hash || !labels.includes(e.label) || !text(e.note,2000)) ||
      new Set(data.entries.map(e=>e.id)).size!==data.entries.length ||
      data.missed.some(e=>!text(e.title,240) || !text(e.note,2000) || e.hash!==bodyHash(e.title+'\n'+e.note))) throw conflict();
  return {...data,labels,hashes:Object.fromEntries(hashes),version:sha256Value(data)};
}

function save(root,row,body) {
  const current=read(root,row);
  if (!body || body.version!==current.version || body.digest!==row.digest || body.head!==row.head ||
      body.attempt!==row.id) throw conflict();
  const {binding,entries,missed}=current;
  const at=nowIso();
  if (!text(body.note??'',2000)) throw httpError(400,'Use at most 2,000 characters for the note.');
  const note=(body.note??'').trim();
  if (body.action==='missed') {
    if (!text(body.title,240) || !body.title.trim() || !note)
      throw httpError(400,'Provide a title and evidence for the missed finding.');
    const title=body.title.trim(),hash=bodyHash(title+'\n'+note);
    if (missed.some(e=>e.hash===hash)) throw httpError(409,'This missed finding has already been saved.');
    missed.push({id:randomUUID(),title,note,hash,at});
  } else if (body.action==='remove-missed') {
    const index=missed.findIndex(e=>e.id===body.id && e.hash===body.hash);
    if (index<0) throw conflict();
    missed.splice(index,1);
  } else if (body.action==='assess' || body.action==='clear') {
    const {id,hash,label}=body;
    if (typeof id!=='string' || !Object.hasOwn(current.hashes,id) || current.hashes[id]!==hash) throw conflict();
    if (body.action==='assess' && !labels.includes(label)) throw httpError(400,'Invalid assessment.');
    const index=entries.findIndex(e=>e.id===id);
    if (index>=0) entries.splice(index,1);
    if (body.action==='assess') entries.push({id,hash,label,note,at});
  } else throw httpError(400,'Invalid feedback action.');
  writeJsonAtomic(location(root,binding),{binding,entries,missed},{retryRename:true});
  return read(root,row);
}
module.exports={read,save};
