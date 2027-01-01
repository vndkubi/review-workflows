'use strict';
const {Worker,workerData,parentPort} = require('node:worker_threads');
const {execFileSync} = require('node:child_process');

// Keys include non-regular and unsupported POMs as explicit boundaries.
function classify(files,poms) {
  const boundaries = new Set(poms.keys());
  const parents = new Map();
  for (const [file,entries] of poms) {
    if (!entries) continue;
    for (const [sub,profiles] of entries) {
      const key=file.slice(0,-7)+sub+'/pom.xml';
      boundaries.add(key);
      parents.set(key,parents.has(key)?null:{file,profiles});
    }
  }
  const known = new Map();
  function visit(key) {
    if (!poms.get(key)) return null;
    if (known.has(key)) return known.get(key);
    if (key==='pom.xml') return 'root';
    const parent=parents.get(key);
    if (!parent) return null;
    const previous=visit(parent.file);
    const value=!previous?null:parent.profiles.length||previous==='conditional'?'conditional':'direct';
    known.set(key,value);
    return value;
  }
  return files.map(file=>{
    const parts=file.split('/');
    if(parts.length>64)return null;
    parts.pop();
    while (true) {
      const key=parts.length?parts.join('/')+'/pom.xml':'pom.xml';
      if (boundaries.has(key)) {
        const kind=visit(key);
        return kind?{key,kind}:null;
      }
      if (!parts.length) return null;
      parts.pop();
    }
  });
}

// Only read regular ancestor blobs from the pinned tree. Never read a checkout POM.
function inspect(dir,sha,files,deadline) {
  if (!files.length) return [];
  function git(args,input,maxBuffer) {
    const timeout = deadline-Date.now();
    if (timeout<=0) throw Error();
    return execFileSync('git',['--no-lazy-fetch','--no-replace-objects','--no-optional-locks',...args],
      {cwd:dir,input,timeout,maxBuffer,windowsHide:true,stdio:['pipe','pipe','ignore'],
        env:{...process.env,GIT_TERMINAL_PROMPT:'0'}});
  }
  const wanted = new Set(['pom.xml']);
  for (const file of files) {
    const parts = file.split('/');
    if (parts.length>64) continue;
    parts.pop();
    while (parts.length) {
      const key = parts.join('/')+'/pom.xml';
      if (wanted.has(key)) break;
      wanted.add(key);
      if (wanted.size>50000) throw Error();
      parts.pop();
    }
  }
  const tree = git(['ls-tree','-r','--full-tree','-z',sha],null,32*1024*1024);
  const poms = new Map(), blobs = new Map();
  for (const entry of new TextDecoder('utf-8',{fatal:true}).decode(tree).split('\0')) {
    const tab = entry.indexOf('\t'), key = entry.slice(tab+1);
    if (!wanted.has(key)) continue;
    poms.set(key,null);
    const match = /^100(?:644|755) blob ([a-f0-9]{40})$/.exec(entry.slice(0,tab));
    if (match) blobs.set(key,match[1]);
  }
  if (!blobs.has('pom.xml')) return files.map(()=>null);
  const parse = require('../../tools/route-parsers/modules');
  const entries = [...blobs];
  // Many small modules can share the same byte budget. Never publish a prefix.
  let remaining = 4*1024*1024;
  for (let i=0; i<entries.length; i+=256) {
    if (remaining<=0) throw Error();
    const batch = entries.slice(i,i+256);
    const data = git(['cat-file','--batch'],batch.map(([,id])=>id).join('\n')+'\n',remaining);
    remaining-=data.length;
    let pos = 0;
    for (const [file,id] of batch) {
      const nl = data.indexOf(10,pos);
      if (nl<0) throw Error();
      const [hash,type,size] = data.toString('ascii',pos,nl).split(' ');
      const end = nl+1+Number(size);
      if (hash!==id || type!=='blob' || data[end]!==10) throw Error();
      try { poms.set(file,parse(data.subarray(nl+1,end))); }
      catch { /* Unsupported POM stays an explicit boundary. */ }
      pos=end+1;
    }
    if (pos!==data.length) throw Error();
  }
  return classify(files,poms);
}

function summarize({dir,head,merge,changed,removed,deadline}) {
  const groups = [], totals = {root:0,direct:0,conditional:0,unknown:0,groups};
  for (const [side,sha,files] of [['head',head,changed],['deleted',merge,removed]]) {
    const counts = new Map();
    for (const item of inspect(dir,sha,files,deadline)) {
      if (!item) { totals.unknown++; continue; }
      totals[item.kind]++;
      if (item.kind==='root') continue;
      if (!counts.has(item.key)) counts.set(item.key,{pom:item.key,kind:item.kind,side,files:0});
      counts.get(item.key).files++;
    }
    groups.push(...counts.values());
  }
  groups.sort((a,b)=>b.files-a.files);
  return totals;
}

// Bound the optional CPU and Git work independently of the folder preview.
async function preview(dir,pin,rows,deadline) {
  const gap = {gap:'Maven grouping unavailable. Check the optional route parsers and repository size.'};
  const timeout = Math.min(5000,deadline-Date.now()-1000);
  if (timeout<=0 || rows.length>50000) return gap;
  const changed = [], removed = [];
  for (const {file,status} of rows) (status==='D'?removed:changed).push(file);
  try {
    const worker = new Worker(__filename,{workerData:{dir,...pin,changed,removed,deadline:Date.now()+timeout},
      resourceLimits:{maxOldGenerationSizeMb:192}});
    return await new Promise(resolve=>{
      const timer = setTimeout(()=>{worker.terminate();resolve(gap);},timeout);
      worker.once('message',resolve);
      worker.once('error',()=>resolve(gap));
      worker.once('exit',()=>{clearTimeout(timer);resolve(gap);});
    });
  } catch { return gap; }
}

if (require.main===module && parentPort) parentPort.postMessage(summarize(workerData));
module.exports = {classify,preview};
