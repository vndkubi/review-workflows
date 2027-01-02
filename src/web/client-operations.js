'use strict';
const {execFileSync} = require('node:child_process');
const {Worker, isMainThread, parentPort, workerData} = require('node:worker_threads');

const fields=['web','mobile','server','api','prefix','sdk','dart','helper','enums','enumModule'];
const file=(s,ext)=>/^[\w.-]+(?:\/[\w.-]+)*$/.test(s) && !s.split('/').some(x=>/^\.+$/.test(x)) && s.endsWith(ext);
function options(values,client) {
  if (values.length !== fields.length || values.some(x=>typeof x !== 'string' || x.length>240)) throw Error();
  const o=Object.fromEntries(fields.map((k,i)=>[k,values[i]]));
  const moduleName=s=>/^[\w@#./-]+$/.test(s);
  const validWeb=file(o.web,'.ts') && moduleName(o.sdk) && (!o.helper || moduleName(o.helper));
  const validMobile=file(o.mobile,'.dart') && /^package:\w+\/[\w./-]+\.dart$/.test(o.dart);
  if ((client==='mobile' ? o.web || o.sdk || o.helper : !validWeb) ||
      (client==='web' ? o.mobile || o.dart : !validMobile) ||
      !file(o.server,'.ts') || !file(o.api,'.json') ||
      !/^\/[\w.-]+(?:\/[\w.-]+)*$/.test(o.prefix) || Boolean(o.enums)!==Boolean(o.enumModule) ||
      (o.enums && (!file(o.enums,'.ts') || !moduleName(o.enumModule)))) throw Error();
  return client ? {...o,client} : o;
}

function job(body,pin,parent) {
  if (body.mode==='client-search') {
    if (parent?.args?.[0]!=='client-operations' ||
        parent.operations.filter(x=>x.unique && x.id===body.id).length!==1) throw Error();
    const args=[body.mode,body.role,body.root,body.id,...parent.args];
    validate(args);
    return {kind:'discovery',title:'Find calls · '+body.id,args};
  }
  if (['request-fields','dto-fields'].includes(body.mode)) {
    const base=pin(body.repo,body.base),head=pin(body.repo,body.head);
    const args=[body.mode,base.repo,base.sha,head.sha,body.file];
    validate(args);
    return {kind:'discovery',title:(body.mode==='dto-fields'?'NestJS input fields · ':'Request fields · ')+base.repo,args};
  }
  const args=['client-operations'];
  const {client}=body;
  if (client!==undefined && !['web','mobile'].includes(client)) throw Error();
  for (const k of ['web','mobile','server']) {
    if (client && k!=='server' && k!==client) {
      if (body[k]!==undefined) throw Error();
      args.push('','');
      continue;
    }
    const {repo,sha}=pin(body[k].repo,body[k].ref);
    args.push(repo,sha);
  }
  args.push(...fields.map(k=>body.files[k]??''));
  if (client) args.push(client);
  validate(args);
  return {kind:'discovery',title:'Client operations · '+args[5],args};
}

function validate(args) {
  if (args[0]==='client-search') {
    const [,role,folder,id]=args;
    if (args[4]!=='client-operations' || !['web','mobile'].includes(role) ||
        typeof folder!=='string' || folder.length>240 || !/^\w/.test(folder) || !file(folder,'') ||
        typeof id!=='string' || !/^[A-Za-z_]\w{0,150}$/.test(id)) throw Error();
    const o=validate(args.slice(4));
    if (!o[role]) throw Error();
    return {...o,role,folder,id};
  }
  if (args[0]==='dto-fields') {
    if (args.length!==5 || args[2]===args[3] || ![2,3].every(i=>/^[a-f0-9]{40}$/.test(args[i])) ||
        typeof args[4]!=='string' || args[4].length>240 || !/^[\w][\w./-]*$/.test(args[4]) || !file(args[4],'')) throw Error();
    return {root:args[4]};
  }
  if (args[0]==='request-fields') {
    if (args.length!==5 || args[2]===args[3] || ![2,3].every(i=>/^[a-f0-9]{40}$/.test(args[i])) ||
        typeof args[4]!=='string' || args[4].length>240 || !file(args[4],'.json')) throw Error();
    return {api:args[4]};
  }
  // Legacy 17-field jobs always require both clients. Only a tagged job may omit a pair.
  const client=args[17];
  if (args[0]!=='client-operations' || !(args.length===17 ||
      (args.length===18 && ['web','mobile'].includes(client)))) throw Error();
  const omitted=client==='web'?3:client==='mobile'?1:null;
  for (const i of [1,3,5]) {
    if (i===omitted) {
      if (args[i]!=='' || args[i+1]!=='') throw Error();
    } else if (typeof args[i]!=='string' || !args[i] || typeof args[i+1]!=='string' ||
        !/^[a-f0-9]{40}$/.test(args[i+1])) throw Error();
  }
  return options(args.slice(7,17),client);
}

function source({cwd,sha},file,limit) {
  const run=args=>execFileSync('git',args,{cwd,windowsHide:true,timeout:5000,maxBuffer:limit,
    stdio:['ignore','pipe','ignore'],env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',
      GIT_TERMINAL_PROMPT:'0',GIT_LITERAL_PATHSPECS:'1'}});
  const entry=run(['ls-tree','-z',sha,'--',file]).toString();
  const hit=/^100(?:644|755) blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(entry);
  if (!hit || hit[2]!==file) throw Error();
  const bytes=run(['cat-file','blob',hit[1]]);
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if (bytes.length>limit || /\0|\r(?!\n)|[\u2028\u2029]/.test(text)) throw Error();
  return text;
}

async function inspect(args,pin) {
  const o=validate(args);
  if (o.folder) {
    const i=o.role==='web'?5:7;
    const client=pin(args[i],args[i+1]),server=pin(args[9],args[10]);
    let sources,api;
    try {
      sources=require('./dto-source').sources(client,o.folder,o.role);
      api=source(server,o.api,4194304);
    } catch {
      throw Error('Cannot read supported sources. Check the pinned API and folder, regular UTF-8 files, paths and limits. Try a smaller folder.');
    }
    return analyze(args,{sources,api,o});
  }
  if (o.root) {
    const files={};
    for (const [key,i] of [['baseline',2],['current',3]]) {
      const repo=pin(args[1],args[i]);
      try { files[key]=require('./dto-source').sources(repo,o.root); }
      catch { throw Error('Cannot read supported '+key+' source. Check controllers/ and dtos/ under the selected root, UTF-8 and size limits.'); }
    }
    return analyze(args,{files,root:o.root});
  }
  if (args[0]==='request-fields') {
    const files={};
    for (const [key,i] of [['baseline',2],['current',3]]) {
      const repo=pin(args[1],args[i]);
      try { files[key]=source(repo,o.api,4194304); }
      catch { throw Error('Cannot read supported '+key+' JSON file. Check path, size, UTF-8 and revision.'); }
    }
    return analyze(args,{files,requests:true});
  }
  const [web,mobile,server]=[1,3,5].map(i=>args[i]?pin(args[i],args[i+1]):null);
  const files={};
  for (const [key,repo] of Object.entries({web,mobile,server,api:server,enums:server})) {
    if (!o[key]) continue;
    try { files[key]=source(repo,o[key],key==='api'?4194304:524288); }
    catch { throw Error('Cannot read supported '+key+' file. Check Git path, size, UTF-8 and revision.'); }
  }
  return analyze(args,{files,o});
}

function analyze(args,workerData) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData,resourceLimits:{maxOldGenerationSizeMb:256}});
    const timer=setTimeout(()=>{worker.terminate();reject(Error('Cannot read supported files within 20 seconds.'));},20000);
    worker.once('error',()=>reject(Error()));
    worker.once('exit',()=>{clearTimeout(timer);reject(Error());});
    worker.once('message',({rows,missing})=>{
      clearTimeout(timer);
      if (rows && workerData.sources) resolve({args,search:rows});
      else if (rows) resolve(workerData.root?{args,dtos:rows}:workerData.requests?{args,requests:rows}:{args,operations:rows});
      else reject(Error(missing?'Install parsers with npm ci --ignore-scripts --prefix tools/route-parsers.':
        workerData.sources?'Cannot read supported calls. Check the operation ID, syntax and 100-site limit.':
        workerData.root?'Cannot read supported NestJS source. Check TypeScript syntax and scope limits.':
        workerData.requests?'Cannot read supported OpenAPI 3.0 or 3.1 JSON. Check duplicate keys, path references and size limits.':
        'Cannot read supported source. Check TypeScript and OpenAPI 3 JSON for errors, duplicate keys or unsupported paths.'));
    });
  });
}

if (!isMainThread && require.main===module) {
  (async()=>{
    try {
      if (workerData.sources) {
        const {search}=require('../../tools/route-parsers/client-operations');
        return parentPort.postMessage({rows:await search(workerData)});
      }
      if (workerData.root) {
        const {compare}=require('../../tools/route-parsers/dto-fields');
        return parentPort.postMessage({rows:compare(workerData.files.baseline,workerData.files.current,workerData.root)});
      }
      if (workerData.requests) {
        const {baseline,current}=workerData.files;
        const {compare}=require('../../tools/route-parsers/request-fields');
        return parentPort.postMessage({rows:compare(baseline,current)});
      }
      const {analyze}=require('../../tools/route-parsers/client-operations');
      parentPort.postMessage({rows:await analyze(workerData.files,workerData.o)});
    } catch (err) { parentPort.postMessage({missing:err.code==='MODULE_NOT_FOUND'||err.code==='ENOENT'}); }
  })();
}
module.exports={job,inspect,validate};
