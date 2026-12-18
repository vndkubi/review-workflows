'use strict';
const { dirname } = require('node:path').posix;

// Chunks are checkpoints inside a job. Keep parent coverage, verdicts and
// dependencies intact. A single file or dependency pair is indivisible.
function partition(units, parsed) {
  const sizes = new Map(parsed.map(f=>[f.path,(f.added || 0)+(f.removed || 0)]));
  for (const u of units) {
    if (!['technical','business','orphan'].includes(u.kind) || u.hunt) continue;
    const files = u.covers.filter(k=>k.startsWith('file:')).map(k=>k.slice(5));
    if (!files.length) continue;
    const special = u.special_files || [];
    const links = u.impacts || [];
    const sites = Object.entries(u.check_sites||{}).flatMap(([check,values])=>
      values.map(s=>({check,path:s.path,line:s.line})));
    const base = files.filter(f=>!special.some(s=>s.path===f));
    const total = files.reduce((n,f)=>n+(sizes.get(f)||0),0);
    const n = Math.min(base.length,Math.max(1,Math.ceil(files.length/20),
      Math.ceil(total/1250)+Number(links.length>0),Math.ceil(links.length/12)));
    const chunks = Array.from({length:n},(_,i)=>({
      id:u.id+'.'+(i+1),paths:[],lines:0,callers:[],sites:[]
    }));
    const rows = base.map(file=>{
      const paths=[file,...special.filter(s=>s.peer===file).map(s=>s.path)];
      return {paths,lines:paths.reduce((v,p)=>v+(sizes.get(p)||0),0),
        callers:links.filter(e=>paths.includes(e.to.path)).map(e=>e.id),
        sites:sites.filter(s=>paths.includes(s.path))};
    });
    const weight = g=>g.paths.length/(files.length/n)+g.lines/Math.max(total/n,1)+
      g.callers.length/Math.max(links.length/n,1)+g.sites.length/Math.max(sites.length/n,1);
    rows.sort((a,b)=>weight(b)-weight(a)||a.paths[0].localeCompare(b.paths[0]));
    for (const row of rows) {
      const score = g=>weight(g)-0.35*links.filter(e=>
        (g.paths.includes(e.from.path)&&row.paths.includes(e.to.path)) ||
        (g.paths.includes(e.to.path)&&row.paths.includes(e.from.path))).length-
        0.08*Number(g.paths.some(f=>dirname(f)===dirname(row.paths[0])));
      const target=chunks.find(g=>!g.paths.length) || [...chunks].sort((a,b)=>score(a)-score(b))[0];
      target.paths.push(...row.paths);
      target.lines+=row.lines;
      target.callers.push(...row.callers);
      target.sites.push(...row.sites);
    }
    const same=(a,b)=>JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
    if (!same(files,chunks.flatMap(g=>g.paths)) || new Set(files).size!==files.length)
      throw Error('Invalid file partition for '+u.id);
    if (!same(links.map(e=>e.id),chunks.flatMap(g=>g.callers))) throw Error('Partition lost caller for '+u.id);
    if (chunks.flatMap(g=>g.sites).length!==sites.length) throw Error('Partition lost checklist site for '+u.id);
    u.chunks=chunks;
  }
}

// A short index of literal starting points. Only omit whole supplemental
// lines. The full patch and all required caller checks stay available.
function excerpts(unit,parsed,code,saved=[]) {
  const files=new Map(parsed.map(f=>[f.path,f]));
  const rows=[];
  for(const group of unit.chunks) {
    if(saved.includes(group.id)) continue;
    const chunk=group.id;
    for(const file of group.paths) {
      const f=files.get(file);
      if(!f) continue;
      const lines=f.hunks.flatMap(h=>h.lines);
      for(const sign of ['-','+']) {
        const l=lines.find(l=>l.type===sign && l.text.trim() && l.text.length<=300);
        if(l) rows.push({chunk,path:sign==='-'?f.old_path:file,revision:sign==='-'?'base':'reviewed',
          line:sign==='-'?l.old_line:l.new_line,text:l.text});
      }
    }
    for(const c of unit.impacts||[]) {
      if(c.repo || !group.paths.includes(c.to.path)) continue;
      const text=code(c.from.path)?.[c.from.line-1];
      if(text?.trim() && text.length<=300)
        rows.push({chunk,caller:c.id,path:c.from.path,revision:'reviewed',line:c.from.line,text});
    }
  }
  return rows;
}

function warm(units,identity) {
  const {warmBlobs}=require('./git');
  const head=[],base=[];
  for(const u of units.filter(u=>u.chunks)) {
    const deleted=new Set((u.special_files||[]).filter(x=>x.kind==='deletion').map(x=>x.path));
    for(const file of u.chunks.flatMap(g=>g.paths)) (deleted.has(file)?base:head).push(file);
    for(const c of u.impacts||[]) if(!c.repo) head.push(c.from.path);
  }
  warmBlobs(identity.checkout,identity.head_sha,head);
  warmBlobs(identity.checkout,identity.base_sha,base);
}

function index(units,patch,identity,study) {
  const parsed=require('./patch').parsePatch(patch);
  const paths=[...new Set(units.filter(u=>u.chunks).flatMap(u=>(u.impacts||[]).filter(e=>!e.repo).map(e=>e.from.path)))];
  const batch=require('./reviewer-study').enabled(study,'B1');
  if(batch) warm(units,identity);
  const git=require('./git');
  const blobs=batch?{get:file=>git.showFile(identity.checkout,identity.head_sha,file)}:
    git.readBlobs(identity.checkout,identity.head_sha,paths);
  const cache=new Map();
  function code(file) {
    if(!cache.has(file)) cache.set(file,blobs.get(file)?.split(/\r?\n/));
    return cache.get(file);
  }
  return Object.fromEntries(units.filter(u=>u.chunks).map(u=>[u.id,excerpts(u,parsed,code)]));
}

module.exports={partition,excerpts,index,warm};
