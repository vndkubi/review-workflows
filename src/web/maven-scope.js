'use strict';
const {execFileSync} = require('node:child_process');
const path = require('node:path').posix;

// Read a bounded batch of regular blobs from the same pinned tree as the inventory.
function readPoms(cwd,selected) {
  if (selected.size > 64) throw Error();
  const ids = [...selected.values()];
  const bytes = execFileSync('git',['cat-file','--batch'],{cwd,windowsHide:true,
    timeout:8000,maxBuffer:4*1024*1024,input:ids.join('\n')+'\n',stdio:['pipe','pipe','ignore'],
    env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0'}});
  let pos = 0;
  const texts = new Map();
  for (const [file,id] of selected) {
    const nl = bytes.indexOf(10,pos);
    if (nl < 0) throw Error();
    const [hash,type,length] = bytes.toString('ascii',pos,nl).split(' ');
    pos = nl+1;
    const end = pos+Number(length);
    if (hash !== id || type !== 'blob' || Number(length)>524288 || bytes[end] !== 10) throw Error();
    texts.set(file,bytes.subarray(pos,end));
    pos = end+1;
  }
  if (pos !== bytes.length) throw Error();
  return texts;
}

function mavenScope(cwd,specs,poms) {
  if (!specs.length) return {rows:[]};
  if (poms.size > 10000 || specs.length > 256) return {gap:'Inventory too large for Maven inspection.'};
  const selected = new Map();
  const rows = specs.map(file=>{
    let dir = path.dirname(file);
    for (let depth=0; depth<64; depth++) {
      const pom = path.join(dir,'pom.xml');
      if (poms.has(pom)) {
        if (!poms.get(pom)) return {gap:'Nearest POM is not a regular file.'};
        selected.set(pom,poms.get(pom));
        return {pom};
      }
      if (dir === '.') return {gap:'No ancestor pom.xml found.'};
      dir = path.dirname(dir);
    }
    return {gap:'Path too deep to inspect.'};
  });
  if (!selected.size) return {rows};
  let parse, texts;
  try { parse = require('../../tools/route-parsers/maven'); }
  catch { return {gap:'Install or update the optional route parsers in ARW.'}; }
  try { texts = readPoms(cwd,selected); }
  catch { return {gap:'Could not read the pinned POMs within the size and time limits.'}; }
  const byPom = new Map();
  for (const [pom,bytes] of texts) {
    try { byPom.set(pom,parse(pom,new TextDecoder('utf-8',{fatal:true}).decode(bytes))); }
    catch { /* An unsupported document cannot supply partial evidence. */ }
  }
  rows.forEach((row,i)=>{
    if (!row.pom) return;
    const refs = byPom.get(row.pom)?.filter(r=>r.file === specs[i]);
    if (!refs) row.gap = 'POM unreadable or unsupported.';
    else if (refs.length !== 1) row.gap = refs.length ? 'Multiple declarations match.' : 'No exact supported declaration.';
    else Object.assign(row,{tag:refs[0].tag,line:refs[0].line});
  });
  return {rows};
}

module.exports = {mavenScope};
