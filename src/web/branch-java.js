'use strict';
const {execFileSync} = require('node:child_process');
const path = require('node:path');

function select(tree,changed,links,targets,base) {
  const files=[], boundaries=new Set();
  const entries=new TextDecoder('utf-8',{fatal:true}).decode(tree).split('\0');
  for (const entry of entries) {
    const key=entry.slice(entry.indexOf('\t')+1);
    if (key.endsWith('/pom.xml')) boundaries.add(key);
  }
  for (const entry of entries) {
    const match=/^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(entry);
    if (!match) continue;
    const file=entry.slice(match[0].length);
    if (!file.endsWith('.java') || !file.includes('/src/main/java/')) continue;
    const parts=file.split('/');
    if (parts.length>64) throw Error();
    parts.pop();
    while (parts.length) {
      const dir=parts.join('/')+'/', pom=dir+'pom.xml';
      if (boundaries.has(pom) || links.has(pom) || targets.has(pom)) {
        const producer=changed.has(file) && targets.has(pom);
        const consumer=links.has(pom) && (!base || (!changed.has(file) && base.has(file)));
        if (file.startsWith(dir+'src/main/java/') && (producer || consumer)) {
          if (base && producer && base.has(file)) throw Error();
          if (files.length>=3000) throw Error();
          files.push({file,pom,producer,consumer,hash:match[1],imports:[],types:[],use:new Map(),dot:new Map()});
        }
        break;
      }
      parts.pop();
    }
  }
  return files;
}

function integer(n) {
  const b=Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

function parse(git,files,deadline,extended) {
  const data=git(['cat-file','--batch'],files.map(f=>f.hash+'\n').join(''),16*1024*1024);
  const frames=[integer(files.length)];
  let start=0;
  for (const f of files) {
    const nl=data.indexOf(10,start);
    const [hash,kind,len]=data.toString('ascii',start,nl).split(' ');
    if (nl<start || hash!==f.hash || kind!=='blob' || !/^\d+$/.test(len) || +len>524288) throw Error();
    const end=nl+1+Number(len);
    if (data[end]!==10) throw Error();
    const body=data.subarray(nl+1,end);
    const text=new TextDecoder('utf-8',{fatal:true}).decode(body);
    if (extended && f.consumer) f.lines=text.split('\n');
    frames.push(integer(body.length),body);
    start=end+1;
  }
  if (start!==data.length) throw Error();
  // Run the bundled source launcher from ARW, never from the selected repository.
  const bin=require('../lib/java-ast').javaBin();
  const timeout=deadline-Date.now();
  if (timeout<=0) throw Error();
  const output=execFileSync(bin,['-Xmx256m','-Dfile.encoding=UTF-8','-cp',__dirname,
    path.join(__dirname,'BranchImports.java')],{input:Buffer.concat(frames),windowsHide:true,
    cwd:__dirname,timeout,maxBuffer:8*1024*1024,encoding:'utf8',stdio:['pipe','pipe','ignore']});
  for (const record of output.trimEnd().split(/\r?\n/)) {
    const [key,kind,line,value]=record.split('\t');
    const f=files[/^\/Input(\d+)\.java$/.exec(key)?.[1]];
    if (!f) throw Error();
    if (kind==='file') f.seen=true;
    else if (kind==='error') f.invalid=true;
    else if (!value || !/^[1-9]\d*$/.test(line)) throw Error();
    else if (kind==='type') f.types.push({value,line:+line});
    else if (kind==='import') f.imports.push({value,line:+line});
    else if (kind==='use' || kind==='dot') f[kind].set(value,+line);
    else throw Error();
  }
  if (files.some(f=>!f.seen)) throw Error();
}

// Restrict the second pass to direct edges with changed Java at the tip.
// Compare full Git records (mode, object and path), including rename targets.
function unchangedFiles(git,tree,merge) {
  const decode=buf=>new TextDecoder('utf-8',{fatal:true}).decode(buf).split('\0');
  const base=git(['ls-tree','-r','--full-tree','-z',merge],null,32*1024*1024);
  const old=new Set(decode(base).filter(s=>s.endsWith('.java')));
  const same=new Set();
  for (const entry of decode(tree)) {
    if (old.has(entry)) same.add(entry.slice(entry.indexOf('\t')+1));
  }
  return same;
}

function scan(git,head,changed,refs,deadline,merge) {
  const links=new Map(),targets=new Set(),rows=[];
  const modules=new Set();
  if (merge) for (const file of changed) {
    if (!file.endsWith('.java')) continue;
    const at=file.lastIndexOf('/src/main/java/');
    if (at>0) modules.add(file.slice(0,at)+'/pom.xml');
  }
  for (const r of refs) {
    if (merge ? r.unchanged!==false || !modules.has(r.producer) : !r.unchanged) continue;
    if (!links.has(r.consumer)) links.set(r.consumer,new Set());
    links.get(r.consumer).add(r.producer);
    targets.add(r.producer);
  }
  if (!links.size || !changed.length) return {rows,skipped:0};
  const tree=git(['ls-tree','-r','--full-tree','-z',head],null,32*1024*1024);
  const base=merge && unchangedFiles(git,tree,merge);
  const files=select(tree,new Set(changed),links,targets,base);
  if (!files.some(f=>f.producer) || !files.some(f=>f.consumer)) return {rows,skipped:0};
  parse(git,files,deadline,merge);
  const types=new Map();
  let split=0;
  for (const f of files) {
    if (f.invalid || !f.producer) continue;
    for (const t of f.types) types.set(t.value,types.has(t.value)?null:{f,line:t.line});
  }
  for (const f of files) {
    if (f.invalid || !f.consumer) continue;
    for (const {value:type,line} of f.imports) {
      const decl=types.get(type);
      if (!decl || !links.get(f.pom).has(decl.f.pom)) continue;
      const id=type.slice(type.lastIndexOf('.')+1);
      const site=f.use.get(id) || f.dot.get(id);
      if (!site) continue;
      if (merge && !f.use.has(id) && !f.lines[site-1].includes(id+'.')) { split++; continue; }
      if (rows.length>=1000) throw Error();
      rows.push({file:f.file,line,type,source:decl.f.file,sourceLine:decl.line,
        site,kind:f.use.has(id)?'type':'qualifier'});
    }
  }
  return {rows,skipped:files.filter(f=>f.invalid).length,...(merge?{split}:{})};
}

module.exports={scan};
