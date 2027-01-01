'use strict';
const {execFileSync} = require('node:child_process');
const {Worker, isMainThread, parentPort, workerData} = require('node:worker_threads');

const fields=['web','mobile','server','api','prefix','sdk','dart','helper','enums','enumModule'];
function options(values) {
  if (values.length !== fields.length || values.some(x=>typeof x !== 'string' || x.length>240)) throw Error();
  const o=Object.fromEntries(fields.map((k,i)=>[k,values[i]]));
  const file=(s,ext)=>/^[\w.-]+(?:\/[\w.-]+)*$/.test(s) && !s.split('/').some(x=>/^\.+$/.test(x)) && s.endsWith(ext);
  const moduleName=s=>/^[\w@#./-]+$/.test(s);
  if (!file(o.web,'.ts') || !file(o.mobile,'.dart') || !file(o.server,'.ts') || !file(o.api,'.json') ||
      !/^\/[\w.-]+(?:\/[\w.-]+)*$/.test(o.prefix) || !moduleName(o.sdk) ||
      !/^package:\w+\/[\w./-]+\.dart$/.test(o.dart) ||
      (o.helper && !moduleName(o.helper)) || Boolean(o.enums)!==Boolean(o.enumModule) ||
      (o.enums && (!file(o.enums,'.ts') || !moduleName(o.enumModule)))) throw Error();
  return o;
}

function job(body,pin) {
  const args=['client-operations'];
  for (const k of ['web','mobile','server']) {
    const {repo,sha}=pin(body[k].repo,body[k].ref);
    args.push(repo,sha);
  }
  const values=fields.map(k=>body.files[k]??'');
  options(values);
  return {kind:'discovery',title:'Client operations · '+args[5],args:args.concat(values)};
}

function validate(args) {
  if (args[0]!=='client-operations' || ![2,4,6].every(i=>/^[a-f0-9]{40}$/.test(args[i]))) throw Error();
  return options(args.slice(7));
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
  const [web,mobile,server]=[1,3,5].map(i=>pin(args[i],args[i+1]));
  const files={};
  for (const [key,repo] of Object.entries({web,mobile,server,api:server,enums:server})) {
    if (!o[key]) continue;
    try { files[key]=source(repo,o[key],key==='api'?4194304:524288); }
    catch { throw Error('Cannot read supported '+key+' file. Check Git path, size, UTF-8 and revision.'); }
  }
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{files,o},resourceLimits:{maxOldGenerationSizeMb:256}});
    const timer=setTimeout(()=>{worker.terminate();reject(Error('Cannot read supported files within 20 seconds.'));},20000);
    worker.once('error',()=>reject(Error()));
    worker.once('exit',()=>{clearTimeout(timer);reject(Error());});
    worker.once('message',({rows,missing})=>{
      clearTimeout(timer);
      if (rows) resolve({args,operations:rows});
      else reject(Error(missing?'Install parsers with npm ci --ignore-scripts --prefix tools/route-parsers.':
        'Cannot read supported source. Check TypeScript and OpenAPI 3 JSON for errors, duplicate keys or unsupported paths.'));
    });
  });
}

if (!isMainThread && require.main===module) {
  (async()=>{
    try {
      const {analyze}=require('../../tools/route-parsers/client-operations');
      parentPort.postMessage({rows:await analyze(workerData.files,workerData.o)});
    } catch (err) { parentPort.postMessage({missing:err.code==='MODULE_NOT_FOUND'||err.code==='ENOENT'}); }
  })();
}
module.exports={job,inspect,validate};
