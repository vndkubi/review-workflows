'use strict';
const git=require('../git');
const {filesAt}=require('../related');
// Descriptor and source matches are candidates only. Keep the literal endpoint, never payload text.
function scan({repo,sha,path,text},gaps){
 const facts=[];
 const lines=text.replace(/\/\*[\s\S]*?\*\//g,m=>m.replace(/[^\n]/g,' ')).split(/\r?\n/);
 let prefix='',client=false;
 for(const [i,raw] of lines.entries()){
   const s=raw.trim();
   if(!s||s.startsWith('//'))continue;
   const add=(kind,data)=>facts.push({repo,sha,path,line:i+1,kind,...data,binding:'CANDIDATE',execution:'UNKNOWN'});
   if(/@FeignClient\b/.test(s))client=true;
   const tx=/@(?:[\w.]+\.)?(TransactionalEventListener|Transactional|TransactionAttribute)\b(.*)/.exec(s);
   if(tx){
     const options=tx[2];
     add('TRANSACTION',{annotation:tx[1],propagation:/\b(REQUIRES_NEW|NOT_SUPPORTED|NESTED|MANDATORY|NEVER|SUPPORTS|REQUIRED)\b/.exec(options)?.[1]||'UNSPECIFIED',
       readOnly:/readOnly\s*=\s*true/.test(options),phase:/\b(AFTER_COMMIT|BEFORE_COMMIT|AFTER_ROLLBACK|AFTER_COMPLETION)\b/.exec(options)?.[1],
       rules:options.match(/\b(?:noRollbackFor|rollbackFor|rollbackOn|dontRollbackOn)\s*=\s*(?:\{[^}]+\}|[\w.]+)/g)||[]});
   }
   if(/@Async\b/.test(s))add('ASYNC',{operator:'Async'});
   if(/\bcatch\s*\(/.test(s))add('EXCEPTION_HANDLER',{});
   if(/\bthis\.\w+\s*\(/.test(s))add('SELF_INVOCATION',{});
   const http=/@(Get|Post|Patch|Put|Delete|Request)Mapping\b(.*)/.exec(s);
   if(http){
     const route=/"(\/[\w./{}:-]*)"/.exec(http[2])?.[1];
     const verb=http[1]==='Request'?/RequestMethod\.(\w+)/.exec(http[2])?.[1]:http[1].toUpperCase();
     if(route!==undefined&&!verb&&/\b(class|interface)\b/.test(lines.slice(i,i+5).join(' ')))prefix=route;
     else if(verb&&route!==undefined)add(client?'HTTP_CLIENT':'HTTP_SERVER',{verb,destination:(prefix+route).replace(/\/+/g,'/')});
     else gaps.push({reason:'DYNAMIC_ROUTE',repo,path,line:i+1});
   }
   const request=/\.(getForObject|getForEntity|postForObject|postForEntity|put|delete|uri)\s*\(\s*"(?:https?:\/\/[^/"]+)?(\/[\w./{}:-]*)"/.exec(s);
   if(request){
     const verb=request[1]==='uri'?/\.(get|post|put|delete|patch)\s*\(/i.exec(s)?.[1]:request[1].split('For')[0];
     if(verb)add('HTTP_CLIENT',{verb:verb.toUpperCase(),destination:request[2]});
     else gaps.push({reason:'UNKNOWN_HTTP_METHOD',repo,path,line:i+1});
   }
   const listener=/@(Kafka|Jms)Listener\b(.*)/.exec(s);
   const send=/\b(\w+)\.(send|convertAndSend)\s*\((.*)/.exec(s);
   if(listener||send){
     const protocol=listener?.[1]||(/kafka/i.test(send[1])?'Kafka':/jms/i.test(send[1])?'Jms':null);
     const dest=listener?/(?:topics|destination)\s*=\s*"([\w./:-]+)"/.exec(listener[2]):/^\s*"([\w./:-]+)"/.exec(send[3]);
     if(dest&&protocol)add(listener?'CONSUMES':'PUBLISHES',{protocol,destination:dest[1]});
     else gaps.push({reason:'DYNAMIC_DESTINATION',repo,path,line:i+1});
   }
 }
 return facts;
}
function connect(facts,repo,maxHops,gaps){
 const links=[],seen=new Set([repo]),pairs=new Set();
 const key=f=>JSON.stringify([f.verb||f.protocol,f.destination.replace(/\{[^}]+\}/g,'{}')]);
 const byKey=new Map();
 for(const f of facts.filter(f=>f.destination)){
   const k=key(f);if(!byKey.has(k))byKey.set(k,[]);byKey.get(k).push(f);
 }
 for(let hop=1;hop<=maxHops+1;hop++){
   const before=new Set(seen);
   for(const list of byKey.values())for(const from of list){
     if(!['HTTP_CLIENT','PUBLISHES'].includes(from.kind))continue;
     for(const to of list){
       if(to.repo===from.repo||(!before.has(to.repo)&&!before.has(from.repo))||to.kind!==(from.kind==='PUBLISHES'?'CONSUMES':'HTTP_SERVER'))continue;
       const pair=JSON.stringify([from,to]);if(pairs.has(pair))continue;
       pairs.add(pair);
       if(hop>maxHops){gaps.push({reason:'SERVICE_HOP_LIMIT',repo:from.repo,target:to.repo});continue;}
       links.push({kind:from.verb?'HTTP_REQUEST':'MESSAGE_DELIVERY',from,to,hop,binding:'CANDIDATE',execution:'UNKNOWN'});
       seen.add(from.repo);seen.add(to.repo);
     }
   }
   if(before.size===seen.size)break;
 }
 return links;
}
function boundaries({cwd,repo,head,base,changed,related=[]},config,gaps){
 const facts=[],prior=[];
 const targets=[{name:repo,dir:cwd,sha:head},...(config.cross?related:[])];
 for(const r of targets){
   if(!r.dir||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(r.sha)){gaps.push({reason:'MISSING_RELATED_REPO',repo:r.name});continue;}
   try{
     const files=r.name===repo?changed.filter(x=>x.endsWith('.java')):filesAt(r.dir,r.sha,/\.java$/);
     const entries=git.treeEntries(r.dir,r.sha);
     const accepted=files.filter(f=>!/[\r\n]/.test(f)&&entries.get(f)?.bytes<=1048576);
     if(files.length>accepted.length)gaps.push({reason:'FILE_SCOPE_LIMIT',repo:r.name,count:files.length-accepted.length});
     for(let i=0;i<accepted.length;i+=64){
       const batch=accepted.slice(i,i+64);
       for(const [path,text] of git.readBlobs(r.dir,r.sha,batch))if(text)facts.push(...scan({repo:r.name,sha:r.sha,path,text},gaps));
       if(r.name===repo&&base)for(const [path,text] of git.readBlobs(cwd,base,batch))if(text)prior.push(...scan({repo,sha:base,path,text},gaps));
     }
   }catch{gaps.push({reason:'BOUNDARY_SCAN_FAILED',repo:r.name});}
 }
 const enabled=f=>f.kind==='TRANSACTION'||f.kind==='SELF_INVOCATION'?config.transaction:f.kind==='ASYNC'?config.async:!f.destination||config.cross;
 const filtered=facts.filter(enabled);
 return {facts:filtered,prior:prior.filter(enabled),links:config.cross?connect(filtered,repo,config.hops,gaps):[]};
}
module.exports={scan,connect,boundaries};
