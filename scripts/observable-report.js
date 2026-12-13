'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const order=['A1','B1','C1','C2','B2','A2'];
function median(values){
 const sorted=[...values].sort((a,b)=>a-b),i=sorted.length/2;
 return (sorted[i-1]+sorted[i])/2;
}
function stable(row){
 return JSON.stringify(row.changes,(k,v)=>['id','fact_id','position'].includes(k)?undefined:v);
}
function compare(runs){
 const base=runs.A1,ids=base.rows.map(r=>r.id).sort();
 assert.ok(ids.length&&new Set(ids).size===ids.length,'Empty or duplicate cases');
 const failures=[],results={},rows={};
 for(const k of order){
   const r=runs[k],letter=k[0],first=runs[letter+'1'];
   assert.equal(r.split,base.split);
   assert.equal(r.key,first.key);
   assert.equal(r.tool,first.tool);
   assert.deepEqual(r.config,first.config);
   for(const field of ['jdk','java','level','limit','harness','node'])assert.equal(r.config[field],base.config[field],field);
   for(const field of Object.keys(base.config.behavior))if(field!=='expand')assert.equal(r.config.behavior[field],base.config.behavior[field],field);
   assert.equal(r.config.expansion,letter==='C'?'on':'off');
   if(letter!=='A'){
     assert.equal(r.tool,runs.B1.tool);
     assert.equal(r.config.behavior.expand,letter==='C');
     assert.equal(r.config.behavior.observables,true);
     assert.deepEqual({...r.config.behavior,expand:false},runs.B1.config.behavior);
   }
   assert.deepEqual(r.rows.map(x=>x.id).sort(),ids,'Incomplete case set');
   rows[k]=ids.map(id=>r.rows.find(x=>x.id===id));
   for(const [i,row] of rows[k].entries()){
     assert.ok(!row.blocked&&row.scope_hash&&['total_ms','bytes','peak_node_rss_kb'].every(f=>Number.isFinite(row[f])&&row[f]>0),k+' blocked or missing measurements for '+row.id);
     const a=rows.A1[i];
     for(const field of ['base','head','scope_hash'])assert.equal(row[field],a[field],row.id+' '+field);
     if(stable(a)!==stable(row))failures.push(k+' semantic drift '+row.id);
     if(row.gaps.some(g=>/UNAVAILABLE|FAILED|BLOCKED/.test(g)&&!a.gaps.includes(g)))failures.push(k+' new gap '+row.id);
     if(k[1]==='2'&&JSON.stringify(row.observations)!==JSON.stringify(rows[letter+'1'][i].observations))failures.push(k+' unstable assessments '+row.id);
   }
 }
 for(const k of ['A','B','C']){
   const first=rows[k+'1'],both=first.concat(rows[k+'2']);
   const stats=f=>({median:median(both.map(x=>x[f])),max:Math.max(...both.map(x=>x[f]))});
   const statuses={},gaps={};
   for(const r of first){
     for(const a of r.observations)statuses[a.status]=(statuses[a.status]||0)+1;
     for(const g of r.gaps)gaps[g]=(gaps[g]||0)+1;
   }
   results[k]={tool:runs[k+'1'].tool,ms:stats('total_ms'),node_kib:stats('peak_node_rss_kb'),bytes:stats('bytes'),
     changes:first.reduce((n,r)=>n+r.changes.length,0),statuses,gaps,
     test_only:first.reduce((n,r)=>n+(r.observable_coverage?.test_only||0),0),
     expanded:first.reduce((n,r)=>n+(r.observable_coverage?.expanded_files||0),0)};
 }
 for(const [k,f,limit] of [['B','ms',1.25],['B','node_kib',1.30],['C','ms',1.60],['C','bytes',1.50]]){
   if(results[k][f].median>results.A[f].median*limit)failures.push(k+' '+f+' exceeds '+limit+'x');
 }
 return {split:base.split,results,failures,cases:ids.map((id,i)=>({id,changes:rows.A1[i].changes.length,
   ms:order.map(k=>rows[k][i].total_ms),expanded:rows.C1[i].observable_coverage?.expanded_files,
   statuses:rows.C1[i].observations.map(a=>a.status)}))};
}
function main(mode,opt){
 const dir=path.resolve(opt('input')||opt('output')||'');
 if(!opt('input')&&!opt('output'))throw Error('Specify a benchmark directory');
 if(mode==='observable-corpus'){
   if(!opt('baseline')||!opt('candidate')||String(opt('repeat',2))!=='2')throw Error('Need two isolated tool roots and two repetitions');
   fs.mkdirSync(dir,{recursive:true});
   for(const k of order){
     const file=path.resolve(opt(k[0]==='A'?'baseline':'candidate'),'scripts','semantic-corpus.js');
     execFileSync(process.execPath,[file,'corpus','--output',path.join(dir,k+'.json'),'--split',opt('split','development'),
       ...(opt('case')?['--case',opt('case')]:[])],{stdio:'inherit',env:{...process.env,ARW_BEHAVIOR_EXPAND:k[0]==='C'?'on':'off'}});
   }
 }
 const r=compare(Object.fromEntries(order.map(k=>[k,JSON.parse(fs.readFileSync(path.join(dir,k+'.json'),'utf8'))])));
 if(mode==='observable-report'){
   const lines=['# Offline Java behavior comparison','','A baseline, B paired analysis, C selective expansion. Fresh processes with index cache disabled. Node RSS excludes javac. No quality labels.','',
     '| Variant | Median / max ms | Median / max Node KiB | Median / max bytes | Changes | Assessments |',
     '|---|---|---|---|---|---|',...Object.entries(r.results).map(([k,v])=>'| '+k+' | '+[v.ms,v.node_kib,v.bytes].map(x=>x.median+' / '+x.max).join(' | ')+' | '+v.changes+' | '+JSON.stringify(v.statuses)+' |'),
     '', 'Checks — '+(r.failures.join(', ')||'passed'),'','| Case | Changes | '+order.join(' | ')+' | Expanded |','|---|---|---|---|---|---|---|---|---|',
     ...r.cases.map(c=>'| '+[c.id,c.changes,...c.ms,c.expanded].join(' | ')+' |'),''];
   fs.writeFileSync(path.join(dir,'report.md'),lines.join('\n'));
   fs.writeFileSync(path.join(dir,'summary.json'),JSON.stringify(r,null,2)+'\n');
 }
 console.log(JSON.stringify(r,null,2));
 if(r.failures.length)process.exitCode=1;
}
module.exports={compare,main};
