'use strict';
const fs=require('node:fs');
const {inside,hash}=require('../lean/artifacts');
const {precision}=require('./analysis');
const {adjudicate}=require('./audit');

// Local, explicitly supplied human decisions only. Never edit original cases.
function applyDecisions(rows,entries,keys,labels){
  const decisions=[],seen=new Set(),roots=new Map();
  const byRun=new Map(rows.filter(r=>r.status==='ELIGIBLE').map(r=>[identity(r),r]));
  function identity(r){return JSON.stringify([r.corpus,r.run,r.case_id,r.repeat]);}
  for(const [id,d] of Object.entries(labels)){
    if(d==='') continue;
    const key=keys[id],r=key&&byRun.get(identity(key));
    const f=r?.findings.find(f=>f.id===key.finding);
    if(!f||!r.artifact_digest||!r.labels_hash||r.artifact_digest!==key.artifact_digest||
       r.labels_hash!==key.labels_hash||key.fingerprint!==f.fingerprint||seen.has(f))
      throw Error('Unknown, duplicate or stale decision '+id);
    seen.add(f);
    const verdict=adjudicate(f.evidence,d?.decision);
    if(verdict==='UNLABELLED'||f.decision!=='UNLABELLED'||typeof d.reason!=='string'||!d.reason.trim())
      throw Error('Invalid human decision or unverified evidence '+id);
    const entry=entries.find(e=>e.id===r.case_id&&e.corpus===r.corpus);
    if(!entry||entry.labels_hash!==r.labels_hash) throw Error('Changed labels '+id);
    if(d.root!=null){
      if(d.decision!=='tp'||typeof d.root!=='string'||!/^[-A-Za-z0-9_.]{1,100}$/.test(d.root))
        throw Error('Invalid root '+id);
      if(!roots.has(entry)) roots.set(entry,new Map());
      const map=roots.get(entry);
      if(!Array.isArray(d.labels)) throw Error('Expected label list '+id);
      for(const label of d.labels){
        if(!entry.labels.some(l=>l.id===label&&l.excluded===undefined)||
           (Object.hasOwn(entry.confirmed,label)&&entry.confirmed[label]!==d.root)||
           (map.has(label)&&map.get(label)!==d.root)) throw Error('Conflicting root '+id);
        map.set(label,d.root);
      }
    } else if(d.labels!=null) throw Error('Labels require a confirmed root '+id);
    decisions.push({r,f,verdict,root:d.root});
  }
  for(const [entry,map] of roots) entry.confirmed={...entry.confirmed,...Object.fromEntries(map)};
  for(const {r,f,verdict,root} of decisions){
    f.decision=verdict;
    f.human_root=root;
    if(f.state==='withdrawn'){
      r.rebuttal.withdrawn_unknown--;
      r.rebuttal[verdict==='CONFIRMED_TP'?'withdrawn_tp':'withdrawn_fp']++;
      if(verdict==='CONFIRMED_TP') for(const l of r.labels)
        if(l.trace?.location_matches.includes(f.id)&&root&&entries.some(e=>e.id===r.case_id&&e.corpus===r.corpus&&e.confirmed[l.id]===root))
          l.trace.reason='INCORRECT_WITHDRAWAL';
    }else if(f.state==='stands'&&verdict==='CONFIRMED_TP') r.rebuttal.retained_tp++;
    if(r.stages[f.stage]) r.stages[f.stage].precision=precision(r.findings.filter(g=>g.visible&&g.stage===f.stage).map(g=>g.decision));
  }
  return decisions.length;
}
function load(folder,rows,entries){
  const read=name=>fs.readFileSync(inside(folder,name+'.json'));
  const key=read('key'),labels=read('labels');
  const count=applyDecisions(rows,entries,JSON.parse(key),JSON.parse(labels));
  return {count,keys:hash(key),labels:hash(labels)};
}
module.exports={applyDecisions,load};
