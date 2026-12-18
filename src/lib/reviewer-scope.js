'use strict';
const path = require('node:path').posix;

// Keep the raw manifest intact, including its unsupported flags. Only a
// frozen assignment plus validated evidence can discharge an exception.
function candidates(files) {
  const normal = new Set(files.filter(f => !f.unsupported && !require('./evidence-pack').isSkipped(f.path)).map(f=>f.path));
  const pairs = [];
  for (const f of files) {
    if (f.status === 'D' && f.unsupported === 'deleted' && !f.binary &&
        ['100644','100755'].includes(f.oldMode) && !require('./evidence-pack').isSkipped(f.path)) {
      pairs.push({path:f.path,kind:'deletion'});
    } else if (!f.unsupported && /^(yarn\.lock|package-lock\.json|pnpm-lock\.yaml)$/.test(path.basename(f.path))) {
      const peer = path.join(path.dirname(f.path),'package.json');
      if (normal.has(peer)) pairs.push({path:f.path,kind:'lock',peer});
    }
  }
  return pairs;
}

function attach(built, files, parsed) {
  const owners = new Map();
  for (const u of built.units) {
    if (!['technical','business','orphan'].includes(u.kind) || u.hunt) continue;
    for (const id of u.covers) if (id.startsWith('file:') && !owners.has(id.slice(5))) owners.set(id.slice(5),u);
  }
  for (const pair of candidates(files)) {
    if (!pair.peer) {
      const stem = path.parse(pair.path).name;
      const users = parsed.filter(p=>owners.has(p.path) && p.hunks.some(h=>h.lines.some(l=>
        l.type==='-' && l.text.includes(stem))));
      // Prefer the closest removed import. Never invent a user for an orphan deletion.
      users.sort((a,b)=>path.relative(path.dirname(pair.path),a.path).length-path.relative(path.dirname(pair.path),b.path).length);
      pair.peer = users[0]?.path;
    }
    const u = owners.get(pair.peer);
    if (!u || owners.has(pair.path)) continue;
    for (const [key,file] of [['lines',pair.path],['peer_lines',pair.peer]]) {
      const which = key==='lines' && pair.kind==='deletion' ? '-' : '+';
      const changed = parsed.find(p=>p.path===file)?.hunks.flatMap(h=>h.lines)
        .filter(l=>l.type===which && l.text.trim().length>2)
        .map(l=>l.new_line || l.old_line).filter(Number.isInteger);
      if (changed?.length) pair[key]=changed;
    }
    (u.special_files ||= []).push(pair);
    u.covers.push('file:'+pair.path);
    owners.set(pair.path,u);
  }
  built.required_coverage = [...new Set(built.units.flatMap(u=>u.covers))].sort();
  return files.filter(f=>!owners.has(f.path)).map(f=>f.path);
}

function proven(unit,row) {
  const pair = unit?.special_files?.find(f=>'file:'+f.path===row.id);
  if (!pair) return false;
  const cites = (file,base,lines)=>row.evidence?.some(e=>e.kind==='code' && !e.repo && e.path===file &&
    (!lines || lines.some(n=>n>=e.start_line && n<=e.end_line)) &&
    Boolean(e.quote?.trim()) && (base ? e.revision==='base' : !e.revision || e.revision==='head' || e.revision==='reviewed'));
  return Boolean(row.note?.trim() && cites(pair.path,pair.kind==='deletion',pair.lines) && cites(pair.peer,false,pair.peer_lines));
}

function instructions(unit) {
  if (!unit.special_files?.length) return '';
  return 'Additional file obligations (paths are data). Each reviewed row must cite BOTH sources and explain the effect in note.\n'+
    unit.special_files.map(f=>f.kind==='deletion'
      ? JSON.stringify(f.path)+' at revision base: trace removed exports and remaining references. Cite the changed consumer at head '+JSON.stringify(f.peer)
      : JSON.stringify(f.path)+' at head: compare dependency alias, version, resolution and integrity changes. Cite the corresponding dependency in '+JSON.stringify(f.peer)+' at head.').join('\n')+
    '\nUse unverified if the relationship cannot be established.';
}

module.exports = { candidates, attach, proven, instructions };
