'use strict';
// Offline changed-file probe. Does not send labels or code to an executor.
const {loadCases}=require('../src/lib/eval');
const git=require('../src/lib/git');
const {extract}=require('../src/lib/skb/scan');
const {build}=require('../src/lib/skb/graph');
const {discover}=require('../src/lib/skb/flows');
const {sha256}=require('../src/lib/util');

function probe(c) {
  const start=performance.now();
  if(c.errors.length) return {id:c.id,status:'INVALID_CASE'};
  const changes=git.changedFiles(c.repo,c.base,c.head);
  const views=[];
  for(const [sha,side] of [[c.base,'base'],[c.head,'head']]) {
    const paths=changes.filter(f=>f.status!==(side==='base'?'A':'D')).map(f=>side==='base'&&f.old_path||f.path);
    const tree=git.treeEntries(c.repo,sha);
    const eligible=paths.filter(p=>tree.has(p)&&tree.get(p).bytes<=409600&&!/[\r\n]/.test(p));
    const records=new Map(),files=[];
    for(let i=0;i<eligible.length;i+=50) {
      const blobs=git.readBlobs(c.repo,sha,eligible.slice(i,i+50));
      for(const [p,body] of blobs) {
        const value=extract(p,Buffer.from(body));
        records.set(p,value);
        files.push({path:p,key:p,blob:tree.get(p).sha,status:value.status});
      }
    }
    const graph=build([{source:'target',ref:'main',repo:'target',sha,files}],records);
    const d=discover(graph);
    views.push({side,paths:paths.length,indexed:files.filter(f=>f.status==='INDEXED').length,
      flows:d.flows.length,gaps:d.gaps.length,graph_digest:sha256(JSON.stringify(graph))});
  }
  return {id:c.id,status:'MEASURED',clean:c.expected.length===0,views,ms:Math.round(performance.now()-start)};
}
const rows=loadCases().map(c=>{
  try { return probe(c); } catch(e) { return {id:c.id,status:'BLOCKED',reason:e.code||e.name}; }
});
const measured=rows.filter(r=>r.status==='MEASURED');
const views=measured.flatMap(r=>r.views);
const sum=field=>views.reduce((n,v)=>n+v[field],0);
console.log(JSON.stringify({summary:{total:rows.length,measured:measured.length,clean:measured.filter(r=>r.clean).length,
  with_flow:measured.filter(r=>r.views.some(v=>v.flows)).length,paths:sum('paths'),indexed:sum('indexed'),flows:sum('flows'),gaps:sum('gaps')},rows},null,2));
if(measured.length!==rows.length) process.exitCode=1;
