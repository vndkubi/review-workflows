'use strict';
const {Worker,isMainThread,parentPort,workerData}=require('node:worker_threads');
const {registry,manifest,key}=require('../lib/skb/store');
const {command,snapshot}=require('../lib/skb/sync');
const {reposConfig}=require('../lib/github');

function inspect({id,view,flow,offset,limit,hash}) {
  if(view==='inventory') {
    const scan=require('../lib/skb/scan');
    return require('node:fs').existsSync(scan.report(id))?scan.coverage(id):null;
  }
  const s=snapshot(id,hash);
  if(!s) return {items:[],total:0};
  const repos=reposConfig().repos;
  const page=rows=>({snapshot:s.id,offset,total:rows.length,items:rows.slice(offset,offset+limit)});
  if(view==='features') return page(s.discovery.flows.map(({id,name,source,ref,effects})=>({id,name,source,ref,effects:effects.length})));
  if(view==='contracts') return page(s.graph.nodes.filter(n=>['contract','consumer','endpoint','field','consumer_field'].includes(n.kind)));
  if(view==='architecture') {
    const labels=new Map(s.graph.nodes.map(n=>[n.id,n.source+' · '+n.name+' ('+n.path+':'+n.line+')']));
    const result=page(s.graph.edges);
    result.items=result.items.map(e=>({...e,from:labels.get(e.from),to:labels.get(e.to)||'Unresolved'}));
    return result;
  }
  if(view==='flows') {
    const f=s.discovery.flows.find(x=>x.id===flow);
    if(!f) throw Error('Unknown flow');
    const selected=new Set(f.nodes.slice(offset,offset+limit));
    const nodes=s.graph.nodes.filter(n=>selected.has(n.id));
    const {showFile}=require('../lib/git');
    const {redactSecrets}=require('../lib/guard');
    for(const n of nodes) {
      const dir=repos[n.repo]?.checkout;
      const line=dir && showFile(dir,n.sha,n.path)?.split('\n')[n.line-1];
      n.excerpt=line?redactSecrets(line.slice(0,500)).text:null;
    }
    const record=require('../lib/skb/reason').load(id,s,f);
    return {snapshot:s.id,id:f.id,name:f.name,total:f.nodes.length,nodes,
      edges:s.graph.edges.filter(e=>selected.has(e.from)).slice(0,200),reasoning:record?.value||null};
  }
  const a=require('../lib/skb/audit').audit(id,repos,s);
  if(view==='gaps') return page(a.gaps);
  if(view==='contradictions') return page(a.contradictions);
  if(view==='rules') return page(a.decisions);
  return {snapshot:s.id,status:a.status,coverage:a.coverage,files:s.coverage,revisions:s.revisions,
    flows:s.discovery.flows.length,gaps:a.gaps.length,contradictions:a.contradictions.length};
}

if(!isMainThread && workerData?.skb) parentPort.postMessage(inspect(workerData.skb));

function readPage(skb) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{skb}});
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',code=>{if(code)reject(Error('Knowledge reader failed'));});
  });
}

function routes({queue,who}) {
  const guard=fn=>async (m,q,b)=>{
    try { return await fn(m,q,b); }
    catch(e) { throw require('./data').httpError(400,e.message); }
  };
  return [
    ['GET',/^\/api\/kb\/systems$/,guard(()=>registry('list'))],
    ['POST',/^\/api\/kb\/systems$/,guard((m,q,b)=>registry('init',b.id))],
    ['GET',/^\/api\/kb\/([\w-]+)\/(sources|status|history)$/,guard(m=>command(m[2],m[1],{}))],
    ['GET',/^\/api\/kb\/([\w-]+)\/(features|contracts|architecture|coverage|inventory|gaps|rules|contradictions|flows)(?:\/(BF-[a-f0-9]{64}))?$/,guard((m,q)=>{
      const offset=Number(q.get('offset')||0),limit=Number(q.get('limit')||30);
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>100) throw Error('Invalid page');
      const id=key(m[1]);
      return readPage({id,view:m[2],flow:m[3],offset,limit,hash:q.get('snapshot')||undefined});
    })],
    ['POST',/^\/api\/kb\/([\w-]+)\/sources$/,guard((m,q,b)=>{
      const action=b.action||'add-source';
      if(!['add-source','remove-source','update-source'].includes(action)) throw Error('Invalid action');
      return command(action,m[1],b);
    })],
    ['POST',/^\/api\/kb\/([\w-]+)\/feedback$/,guard((m,q,b)=>command('feedback',m[1],{...b,by:who}))],
    ['POST',/^\/api\/kb\/([\w-]+)\/(scan|sync|resume|retry|pause|analyze)$/,guard((m,q,b)=>{
      const id=key(m[1]),action=m[2],s=manifest(id);
      if(action==='pause') return command(action,id,{});
      const args=['kb',action,id];
      if(action==='analyze') {
        if(!s.active || b.snapshot!==s.active) throw Error('Refresh the snapshot before reasoning');
        if(typeof b.flow==='string' && /^BF-[a-f0-9]{64}$/.test(b.flow)) args.push('--flow',b.flow);
        else if(['standard','deep'].includes(b.mode)) args.push('--mode',b.mode);
        else throw Error('Select a flow or analysis mode');
        args.push('--snapshot',s.active);
        for(const field of ['calls','input','output']) {
          if(!Number.isSafeInteger(b[field])||b[field]<=0) throw Error('Explicit AI budget required');
          args.push('--'+field,String(b[field]));
        }
      }
      return queue.enqueue({kind:'kb',title:id+' · '+action,args});
    })],
  ];
}
module.exports={routes};
