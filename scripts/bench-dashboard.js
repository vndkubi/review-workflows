'use strict';
// node scripts/bench-dashboard.js <PR directory> [--serial] [--quick]
// --serial reproduces the old boot sequence. Every measurement uses a private copy.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { spawnSync } = require('node:child_process');
const quick = process.argv.includes('--quick');
const serial = process.argv.includes('--serial');
const stats = values => {
  const sorted = values.slice().sort((a,b) => a-b);
  const q = p => Math.round(sorted[Math.ceil(sorted.length*p)-1]);
  return { n: values.length, p50: q(.5), p95: q(.95), max: q(1) };
};

async function measure(root, id, cold) {
  Object.assign(process.env, { ARW_RUNS_DIR: root, ARW_WT_DIR: path.join(root,'wt'),
    ARW_ENV_FILE: path.join(root,'.env'), ARW_REPOS_FILE: path.join(root,'repos.json') });
  const { createServer } = require('../src/web/server');
  const server = createServer({port:0});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const histogram = monitorEventLoopDelay({resolution:10});
  histogram.enable();
  let requests = 0;
  function get(route, signal) {
    requests++;
    return new Promise((resolve,reject)=>{
      http.get({hostname:'127.0.0.1',port:server.address().port,path:'/api/'+route,signal,
        headers:{Host:'127.0.0.1:0'}},res=>{
        let bytes=0;
        res.on('data',chunk=>{ bytes+=chunk.length; });
        res.on('error',reject);
        res.on('end',()=>res.statusCode===200 ? resolve(bytes) : reject(Error(route+' HTTP '+res.statusCode)));
      }).on('error',reject);
    });
  }
  const base = 'prs/'+id+'?view=';
  try {
    if (cold) {
      const start=performance.now();
      const list=get('runs').then(()=>performance.now()-start);
      if(serial) await list;
      await Promise.all([get(base+'summary'),get('prs/'+id+'/progress')]);
      return {detail:performance.now()-start,list:await list,rss:process.resourceUsage().maxRSS};
    }
    const report={};
    async function sample(name,fn) {
      const samples=[];
      let bytes;
      for(let i=quick ? -1 : -5;i<(quick?3:30);i++) {
        const start=performance.now();
        bytes=await fn();
        if(i>=0)samples.push(performance.now()-start);
      }
      report[name]={...stats(samples),bytes};
    }
    await sample('list',()=>get('runs'));
    for(const view of ['summary','findings','flows','impact']) {
      await sample(view,()=>get(base+view));
    }
    await sample('50MB',()=>get('prs/perf__heavy__50?view=summary'));
    await sample('tabs',async()=>{
      const c=new AbortController();
      const old=['summary','flows','impact'].map(v=>get(base+v,c.signal).catch(e=>{
        if(e.name!=='AbortError')throw e;
      }));
      await new Promise(resolve=>setTimeout(resolve,25));
      c.abort();
      const last=await get(base+'findings');
      await Promise.all(old);
      return last;
    });
    histogram.disable();
    Object.assign(report,{requests,peakRSSKiB:process.resourceUsage().maxRSS,
      eventLoopP95ms:histogram.percentile(95)/1e6,eventLoopMaxMs:histogram.max/1e6});
    // Separate synchronous probe: logical bytes, including OS cache hits.
    const data=require('../src/web/data');
    const original=fs.readFileSync;
    for(const view of ['summary','findings','flows','impact']){
      let bytes=0;
      fs.readFileSync=function(file,...args){
        const value=original.call(this,file,...args);
        if(String(file).startsWith(root+path.sep))bytes+=Buffer.byteLength(value);
        return value;
      };
      try { data.prDetail(id,view); } finally { fs.readFileSync=original; }
      report[view].readBytes=bytes;
    }
    return report;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function main(){
  if(process.argv[2]==='--child'){
    console.log(JSON.stringify(await measure(process.argv[3],process.argv[4],true)));
    return;
  }
  const source=path.resolve(process.argv[2]||'');
  const id=path.basename(source);
  if(!/^[\w.-]+__[\w.-]+__\d+$/.test(id))throw Error('Pass a PR run directory');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-bench-'));
  console.error(root);
  const dir=path.join(root,'prs',id);
  fs.cpSync(fs.realpathSync(source),dir,{recursive:true});
  const ctx=JSON.parse(fs.readFileSync(path.join(dir,'review/context.json'))).context_id;
  const report={id,serial,quick,node:process.version,cold:{}};
  let count=1;
  for(const size of [10,100,300]){
    // Model repeated metadata reads without duplicating the entire repository.
    for(;count<size;count++){
      const dest=path.join(root,'prs','bench__copy__'+count);
      for(const rel of ['run.json','review/context.json',...['validation','synthesis'].map(k=>'review/revisions/'+ctx+'/'+k+'.json')]){
        if(!fs.existsSync(path.join(dir,rel)))continue;
        fs.mkdirSync(path.dirname(path.join(dest,rel)),{recursive:true});
        fs.linkSync(path.join(dir,rel),path.join(dest,rel));
      }
    }
    const samples=[];
    for(let i=0;i<(quick?1:10);i++){
      const r=spawnSync(process.execPath,[__filename,'--child',root,id,...(serial?['--serial']:[])],{encoding:'utf8'});
      if(r.status!==0)throw Error(r.stderr);
      samples.push(JSON.parse(r.stdout));
    }
    report.cold[size]=Object.fromEntries(['detail','list','rss'].map(k=>[k,stats(samples.map(s=>s[k]))]));
    console.error(size,report.cold[size]);
  }
  const heavy=path.join(root,'prs','perf__heavy__50');
  fs.mkdirSync(heavy);
  fs.writeFileSync(path.join(heavy,'run.json'),JSON.stringify({identity:{repo:'perf/heavy',pr:50}}));
  fs.writeFileSync(path.join(heavy,'static.json'),JSON.stringify({java_evidence:'x'.repeat(50000000)}));
  report.warm=await measure(root,id,false);
  fs.writeFileSync(path.join(root,'metrics.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report));
}
main().catch(err=>{console.error(err);process.exitCode=1;});
