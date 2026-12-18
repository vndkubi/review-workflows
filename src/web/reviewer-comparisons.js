'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {readJson} = require('../lib/util');
const {PR_ID,httpError} = require('./data');
const {idPattern,readBundle,capture} = require('./reviewer-archive');
const {compare} = require('./reviewer-compare');

function folders(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name);
}

// Only look up ids enumerated in the configured runs root. The browser
// cannot pass a filesystem location or ask the API to import an archive.
function catalog(root) {
  const file = path.join(root,'review-comparisons.json');
  const sources = new Map();
  const add = (r,load) => {
    const {id,repo,pr,study,started,status,head} = r;
    if (!idPattern.test(id) || !repo || !pr || !head) throw Error('Invalid comparison metadata');
    sources.set(id,{summary:{id,repo,pr,study:study||'Standard',started,status,head},load});
  };
  try {
    if (fs.existsSync(file)) for (const row of readBundle(file)) add(row,()=>row);
  } catch { throw httpError(409,'Review archive invalid or changed. Export a fresh copy.'); }
  const prs = path.join(root,'prs');
  let unavailable = 0;
  for (const name of folders(prs).filter(n=>PR_ID.test(n))) {
    const attempts = path.join(prs,name,'reviewer','attempts');
    for (const id of folders(attempts).filter(n=>idPattern.test(n))) {
      const dir = path.join(attempts,id);
      if (!fs.existsSync(path.join(dir,'result.json'))) continue;
      try {
        const r = readJson(path.join(dir,'result.json'));
        if (!r.digest || !['completed','partial'].includes(r.status)) continue;
        const s = readJson(path.join(dir,'session.json')), snap = readJson(path.join(dir,'snapshot.json'));
        if (s.id!==id || r.id!==id || s.repo.replace('/','__')+'__'+s.pr!==name) throw Error('Bad id');
        add({...s,status:r.status,head:snap.remote.head},()=>capture(dir));
      } catch { sources.delete(id); unavailable++; }
    }
  }
  return {sources,unavailable};
}
function attempt(root,id) {
  if (!idPattern.test(id)) throw httpError(400,'Invalid review ID.');
  const source=catalog(root).sources.get(id);
  if (!source) throw httpError(404,'Review unavailable.');
  try { return source.load(); }
  catch { throw httpError(409,'Review evidence is incomplete or changed.'); }
}
function comparisons(root,query) {
  const a = query.get('before'), b = query.get('after');
  if ((a!==null || b!==null) && (!idPattern.test(a) || !idPattern.test(b) || a===b))
    throw httpError(400,'Select two different reviewer attempts.');
  const {sources,unavailable}=catalog(root);
  if (a===null) return {unavailable,attempts:[...sources.values()].map(x=>x.summary)
    .sort((x,y)=>String(y.started).localeCompare(String(x.started)))};
  const left = sources.get(a), right = sources.get(b);
  if (!left || !right) throw httpError(404,'Attempt unavailable. Select another pair.');
  if (left.summary.repo!==right.summary.repo || left.summary.pr!==right.summary.pr)
    throw httpError(400,'Select reviews of the same pull request.');
  try { return compare(left.load(),right.load()); }
  catch { throw httpError(409,'Review evidence is incomplete or changed. Comparison unavailable.'); }
}
module.exports = { comparisons, attempt };
