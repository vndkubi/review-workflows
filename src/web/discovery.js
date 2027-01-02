'use strict';
// Dashboard job. All source reads come from Git objects at the two selected
// commits. No builds, package resolution or annotation processing in either repo.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {reposConfig} = require('../lib/github');
const {RUNS} = require('../lib/runs');
const {sha256} = require('../lib/util');
const {sources,rootId} = require('./route-inventory');

const full = /^[a-f0-9]{40}$/;
function revision(ref) {
  if (typeof ref !== 'string' || ref.length > 180 || !/^[\w][\w./-]*$/.test(ref) ||
      ref.includes('..') || ref.includes('//') || ref.endsWith('/') || ref.endsWith('.')) throw Error();
  if (ref === 'HEAD' || full.test(ref) || /^refs\/(heads|remotes)\/.+/.test(ref)) return ref;
  if (ref.startsWith('refs/')) throw Error();
  return 'refs/heads/'+ref;
}

function permitted() {
  if (require('../lib/payment-data').restricted()) throw Error('Unavailable in restricted mode.');
}
function pin(repo,ref) {
  permitted();
  const config = reposConfig().repos;
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !Object.hasOwn(config,repo)) throw Error();
  const cwd = fs.realpathSync(config[repo].checkout);
  const git = args=>execFileSync('git',args,{cwd,windowsHide:true,timeout:4000,encoding:'utf8',
    stdio:['ignore','pipe','ignore'],env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',
      GIT_TERMINAL_PROMPT:'0'}}).trim();
  if (git(['rev-parse','--show-prefix'])) throw Error();
  const sha = git(['rev-parse','--verify','--end-of-options',revision(ref)+'^{commit}']);
  if (!full.test(sha) || (full.test(ref) && sha !== ref)) throw Error();
  return {repo,sha,cwd,gitDir:fs.realpathSync(path.resolve(cwd,git(['rev-parse','--git-common-dir'])))};
}

function resolve([client,clientRef,server,serverRef]) {
  const a = pin(client,clientRef), b = pin(server,serverRef);
  if (a.gitDir === b.gitDir) throw Error();
  return [a,b];
}

function job(body,parent) {
  if (body.mode==='client-search') return require('./client-operations').job(body,pin,readReport(parent).report);
  if (['client-operations','request-fields','dto-fields'].includes(body.mode)) return require('./client-operations').job(body,pin);
  if (body.mode === 'java-scope') {
    const {repo,sha} = pin(body.server,body.serverRef);
    const extra = body.maven === true ? ['maven'] : [];
    return {kind:'discovery',title:(extra.length ? 'Java scope with Maven' : 'Java source scope')+' · '+repo,
      args:['java-scope',repo,sha,...extra]};
  }
  const [a,b] = resolve([body.client,body.clientRef,body.server,body.serverRef]);
  return {kind:'discovery',title:a.repo+' + '+b.repo,args:[a.repo,a.sha,b.repo,b.sha]};
}

const only = rows=>rows.length === 1 ? rows[0] : null;
function connect(call,ops,views,events,types) {
  const ui = call.serviceClass ? only(views.filter(v=>v.service === call.file &&
    v.serviceClass === call.serviceClass && v.method === call.method)) : null;
  const op = call.path ? only(ops.filter(o=>o.root === call.root && o.verb === call.verb && o.path === call.path)) : null;
  const action = op && only(events.filter(r=>/Controller(?:V\d+)?\.java$/.test(r.file) &&
    r.in === op.operation && r.owner?.endsWith('Service') && /^(save|delete)/.test(r.name) && r.params === 1));
  const impl = action && only(types.filter(v=>v.supers.includes(action.owner)));
  const save = impl && only(events.filter(r=>r.file === impl.file && r.in === action.name &&
    r.owner?.endsWith('Repository') && ['save','delete'].includes(r.name) && r.params === 1));
  return {ui,op,action,save};
}

// Use only the program from this discovery job. Line coordinates alone
// cannot disambiguate adjacent declarations sharing a line or a nested body.
function javaRanges(graph,files) {
  const program = graph.analysis?.program;
  if (!Array.isArray(program)) return ()=>null;
  const byFile = new Map();
  for (const {file,text} of files) {
    if (/\r(?!\n)|\\u+[0-9a-fA-F]{4}/.test(text)) continue;
    byFile.set(file,{length:text.split('\n').length,methods:[]});
  }
  for (const m of program) byFile.get(m.file)?.methods.push(m);
  return event=>{
    const source = byFile.get(event.file);
    if (!source || !Number.isSafeInteger(event.line)) return null;
    const m = only(source.methods.filter(n=>n.line <= event.line && event.line <= n.end));
    if (m?.kind !== 'METHOD' || m.resolution !== 'RESOLVED' || !m.body ||
        !Number.isSafeInteger(m.line) || m.line < 1 || !Number.isSafeInteger(m.end) || m.end > source.length ||
        !m.method?.includes('#'+event.in+'(') || !event.owner ||
        source.methods.some(n=>n !== m && n.line <= m.end && m.line <= n.end)) return null;
    let matches = 0, nested = false;
    require('../lib/behavior/ir').walk(m.body,node=>{
      if (node.anonymous || node.op === 'LAMBDA_EXPRESSION') nested = true;
      if (node.op === 'METHOD_INVOCATION' && node.line === event.line && node.target &&
          node.owner === event.owner && node.name === event.name && node.args?.length === event.params) matches++;
    });
    return !nested && matches === 1 ? {start:m.line,end:m.end} : null;
  };
}

function java(files) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'arw-flow-'));
  try {
    for (const {file,text} of files) {
      if (!/^src\/main\/java\/(?:[\w-]+\/)*[\w-]+\.java$/.test(file)) throw Error();
      const dest = path.join(dir,file);
      fs.mkdirSync(path.dirname(dest),{recursive:true});
      fs.writeFileSync(dest,text,{flag:'wx'});
    }
    const graph = require('../lib/java-ast').javaCallGraph(dir,files.map(r=>r.file),{
      classpath:'',env:{...process.env,ARW_INDEX_CACHE:'off'},timeoutMs:90000});
    if (graph.error || graph.parseErrors.length || graph.ambiguous.size || graph.warnings.length) throw Error();
    const events = [];
    for (const [key,list] of graph.calls) {
      const [file,line] = key.split(':');
      for (const event of list) events.push({...event,file,line:Number(line)});
    }
    return {types:[...graph.types.values()],events,range:javaRanges(graph,files)};
  } finally {
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}

// Only compare declarations. A matching name does not prove the request
// carries this field unchanged. Generate lengths, never allocate test strings.
function compareLengths(form,op,cite) {
  const body = op?.body;
  if (!form?.rules || !body?.ref) return [];
  const pairs = [];
  for (const field of body.fields) {
    const {key,min,max,low,high} = field;
    if (!low || !high || !only(body.fields.filter(f=>f.key === key))) continue;
    const limit = name=>only(form.rules.filter(r=>r.field === key && r.bound === name))?.limit;
    const from = limit('minLength'), to = limit('maxLength');
    const endpoints = [from,to,min,max];
    if (!endpoints.every(n=>Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER) ||
        from > to || min > max) continue;
    const refs = [body.ref,low,high].map(r=>cite({file:op.file,line:r.line},body.schema));
    if (!refs.every(Boolean)) continue;
    const lengths = new Set(endpoints.flatMap(n=>[n-1,n,n+1]));
    const cases = [...lengths].filter(n=>n >= 0).sort((a,b)=>a-b).map(n=>({
      n,client:n >= from && n <= to,api:n >= min && n <= max
    }));
    pairs.push({field:key,client:[from,to],api:[min,max],differs:from !== min || to !== max,refs,cases});
  }
  return pairs;
}

function discover(args) {
  const [a,b] = resolve(args);
  let angular, openapi, callers, dates;
  try {
    dates = require('../../tools/route-parsers/request-dates');
    angular = require('../../tools/route-parsers/angular');
    openapi = require('../../tools/route-parsers/openapi');
    callers = require('../../tools/route-parsers/components');
  } catch { throw Error('Install parsers in ARW with npm ci --ignore-scripts --prefix tools/route-parsers.'); }
  const gaps = [], lines = new Map();
  function read(pin,scope) {
    const files = sources(pin.cwd,pin.sha,pin === a,scope);
    for (const {file,text} of files) lines.set(file,text.split('\n'));
    return files;
  }
  let calls, views = [], ops = [], graph = {events:[],types:[]};
  console.log('Reading Angular service calls at '+a.sha);
  try {
    calls = angular(read(a),rootId,dates);
    if (!calls.length || calls.length > 500) throw Error();
  } catch { throw Error('Cannot read supported Angular writes. Check environment.ts, service paths and limits.'); }
  let forms = [];
  try { forms = read(a,'forms'); }
  catch { gaps.push('Form sources unavailable or outside supported paths.'); }
  try { views = callers(read(a,'components'),forms,dates); }
  catch { gaps.push('Component sources unavailable or unsupported.'); }
  console.log('Reading OpenAPI at '+b.sha);
  try {
    const result = openapi(read(b),rootId,{readback:true});
    if (result.length > 500) throw Error();
    ops = result;
  } catch { gaps.push('OpenAPI unavailable or unsupported.'); }
  if (ops.length) {
    console.log('Indexing Java calls. No project build.');
    try { graph = java(read(b,'java')); }
    catch { gaps.push('Java calls unavailable. Check JDK 11+, source paths, syntax and size limits.'); }
  }
  function cite(row,label) {
    if (!row) return null;
    const quote = lines.get(row.file)?.[row.line-1]?.trim();
    if (!quote || quote.length > 512 || label.length > 200) return null;
    return {label,file:row.file,line:row.line,quote};
  }
  function formEvidence(info) {
    if (!info) return null;
    const refs = rows=>rows.filter(Boolean).map(row=>cite(row,'Client form'));
    const links = refs([info.form,info.argument,info.schema]);
    const rules = info.rules.map(r=>({field:r.field,label:r.label,bound:r.bound,limit:r.limit,refs:refs([r.binding,r,r.helper])}));
    const unknown = refs(info.unknown);
    if (![...links,...rules.flatMap(r=>r.refs),...unknown].every(Boolean)) return null;
    return {links,rules,unknown};
  }
  const flows = calls.map(call=>{
    const {ui,op,action,save} = connect(call,ops,views,graph.events,graph.types);
    const steps = [cite(ui,ui && path.basename(ui.file,'.component.ts')),cite(call,call.method),
      cite(op,op?.operation),cite(action,action && action.in+' → '+action.name),
      cite(save,save && save.owner.split('.').pop()+'.'+save.name)];
    for (const [step,event] of [[steps[3],action],[steps[4],save]]) {
      const range = step && graph.range(event);
      if (range) step.javaRange = range;
    }
    let branches = null;
    if (ui?.branches) {
      const refs = rows=>rows.map(line=>cite({file:ui.file,line},call.method));
      const {kind,next,error} = ui.branches;
      const pair = {kind,next:refs(next),error:refs(error)};
      if ([...pair.next,...pair.error].every(Boolean)) branches = pair;
    }
    const form = formEvidence(ui?.form);
    const lengthPairs = steps.slice(0,3).every(Boolean) ? compareLengths(form,op,cite) : [];
    const date = form && steps[0] && steps[1] && dates.match(ui,call);
    const refs = date && date.refs.map(r=>cite(r,'Date field'));
    const dateCheck = refs?.every(Boolean) ? {field:date.field,refs} : null;
    const row = {form,lengthPairs,dateCheck,branches,method:call.method,verb:call.verb,route:op?.route || call.path || null,
      summary:op?.summary || '',steps};
    if (steps[1] && steps[2] && op?.readback) {
      const {operation,refs} = op.readback;
      const sources = refs.map(ref=>cite({file:op.file,line:ref.line},operation));
      if (sources.every((source,i)=>source?.quote === refs[i].quote)) row.readback = {operation,refs:sources};
    }
    return row;
  });
  return {args,gaps,flows};
}

function location(id) {
  if (!/^[a-z0-9]+-[a-f0-9]{6}$/.test(id)) throw Error();
  return path.join(RUNS,'.jobs',id+'.flows.json');
}

function readReport(job,finishing = false) {
  permitted();
  if (job?.kind !== 'discovery' || (!finishing && job.status !== 'succeeded')) throw Error();
  const bytes = fs.readFileSync(location(job.id));
  const digest = sha256(bytes);
  if (!finishing && digest !== job.flowDigest) throw Error();
  const report = JSON.parse(bytes);
  if (JSON.stringify(report.args) !== JSON.stringify(job.args)) throw Error();
  if (job.args[0]==='client-search') {
    const {folder,role}=require('./client-operations').validate(job.args);
    const {files,mentions,sites}=report.search;
    if (!Number.isSafeInteger(files) || files<1 || files>512 || !Number.isSafeInteger(mentions) ||
        mentions<0 || mentions>files || !Array.isArray(sites) || sites.length>100 ||
        new Set(sites.map(s=>s.file)).size>mentions) throw Error();
    for (const {file,line,helper} of sites) {
      if (typeof file!=='string' || !file.startsWith(folder+'/') || !file.endsWith(role==='web'?'.ts':'.dart') ||
          file.length>240 || !/^[\w./-]+$/.test(file) || file.split('/').some(s=>!s || /^\.+$/.test(s)) ||
          !Number.isSafeInteger(line) || line<1 || typeof helper!=='string' || helper.length>240 ||
          !/^[\w@#./-]*$/.test(helper) || (role==='mobile' && helper)) throw Error();
    }
  } else if (['request-fields','dto-fields'].includes(job.args[0])) {
    require('./client-operations').validate(job.args);
    const r=job.args[0]==='dto-fields'?report.dtos:report.requests;
    if (!Number.isSafeInteger(r?.compared) || !Array.isArray(r.gaps) || !Array.isArray(r.changes) ||
        r.changes.length>r.compared || r.compared+r.gaps.length>4000) throw Error();
  } else if (job.args[0] === 'client-operations') {
    const {client}=require('./client-operations').validate(job.args);
    if (!Array.isArray(report.operations) || report.operations.length > 200) throw Error();
    for (const op of report.operations) for (const role of ['web','mobile']) {
      if (client && role!==client ? op[role]!==null : !Array.isArray(op[role])) throw Error();
    }
  } else if (job.args[0] === 'java-scope') {
    const maven = job.args.length === 4 && job.args[3] === 'maven';
    if ((!maven && job.args.length !== 3) || Boolean(report.scope?.maven) !== maven ||
        !full.test(job.args[2]) || !Array.isArray(report.scope?.roots)) throw Error();
  } else if (!report.flows?.length) throw Error();
  return {report,digest};
}

async function main() {
  try {
    const args = process.argv.slice(2);
    const result = ['client-operations','client-search','request-fields','dto-fields'].includes(args[0]) ? await require('./client-operations').inspect(args,pin)
      : args[0] === 'java-scope'
      ? {args,scope:await require('./source-scope').inspectScope(pin(args[1],args[2]),args[3] === 'maven')}
      : discover(args);
    if (process.env.ARW_DISCOVERY_JOB) {
      fs.writeFileSync(location(process.env.ARW_DISCOVERY_JOB),JSON.stringify(result),{flag:'wx'});
      if (result.search) return console.log(result.search.sites.length+' possible calls. Check the files and imports.');
      if (result.dtos) return console.log(result.dtos.compared+' NestJS handlers compared. Check gaps in the report.');
      if (result.requests) return console.log(result.requests.compared+' request schemas compared. Check gaps in the report.');
      if (result.operations) return console.log(result.operations.length+' operations in scope. Check client links and gaps.');
      console.log(result.scope ? 'Java source inventory complete. Inspect excluded paths in the result.' : result.flows.length+' write candidates. Inspect gaps in the result.');
    } else console.log(JSON.stringify(result,null,2));
  } catch (err) {
    console.error(err.message.startsWith('Install parsers') || err.message.startsWith('Cannot read supported') ?
      err.message : 'Discovery failed. Check configured repositories, commits and local tools.');
    process.exitCode = 1;
  }
}
if (require.main === module) main();
module.exports = {revision,job,connect,javaRanges,compareLengths,discover,readReport};
