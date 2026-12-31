'use strict';
const {spawn} = require('node:child_process');

// Read only tree entries. An incomplete listing must never look like an empty repository.
async function scopeFromTree(stream, limit=128*1024*1024, poms) {
  const roots = new Map(), specs = [];
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let bytes = 0, otherJava = 0, skipped = 0, carry = Buffer.alloc(0), retained = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw Error();
    const data = carry.length ? Buffer.concat([carry,chunk]) : chunk;
    let start = 0, end;
    while ((end=data.indexOf(0,start)) !== -1) {
      if (end-start > 65536) throw Error();
      const entry = decoder.decode(data.subarray(start,end));
      start = end+1;
      const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40})\t(.+)$/u.exec(entry);
      if (!match || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(match[4])) throw Error();
      const [,mode,type,id,file] = match;
      if (poms && poms.size <= 10000 && /(^|\/)pom\.xml$/.test(file)) {
        const regular = type === 'blob' && (mode === '100644' || mode === '100755');
        poms.set(file,regular ? id : null);
      }
      if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) { skipped++; continue; }
      if (/(^|\/)openapi\.ya?ml$/i.test(file)) {
        specs.push(file);
        retained += file.length;
      }
      if (file.endsWith('.java')) {
        const root = /^(?:.*?\/)?src\/main\/java\//.exec(file)?.[0].slice(0,-1);
        if (!root) { otherJava++; continue; }
        if (!roots.has(root)) {
          roots.set(root,{path:root,files:0,controllers:0});
          retained += root.length;
        }
        const row = roots.get(root);
        row.files++;
        if (/Controller(?:V\d+)?\.java$/.test(file)) row.controllers++;
      }
      if (retained > 1024*1024 || roots.size+specs.length > 10000) throw Error();
    }
    carry = data.subarray(start);
    if (carry.length > 65536) throw Error();
  }
  if (carry.length) throw Error();
  return {roots:[...roots.values()].sort((a,b)=>a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    specs:specs.sort(),otherJava,skipped,bytes};
}

async function inspectScope({cwd,sha},maven=false) {
  const child = spawn('git',['ls-tree','-rz',sha,'--','.'],{cwd,windowsHide:true,
    stdio:['ignore','pipe','ignore'],env:{...process.env,GIT_NO_LAZY_FETCH:'1',
      GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0'}});
  const ended = new Promise(resolve=>{
    child.once('error',()=>resolve(false));
    child.once('close',code=>resolve(code === 0));
  });
  const timer = setTimeout(()=>child.kill(),30000);
  try {
    const poms = maven ? new Map() : null;
    const scope = await scopeFromTree(child.stdout,undefined,poms);
    if (!await ended) throw Error();
    if (maven) scope.maven = require('./maven-scope').mavenScope(cwd,scope.specs,poms);
    return scope;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && !child.signalCode) child.kill();
  }
}
module.exports = {scopeFromTree,inspectScope};
