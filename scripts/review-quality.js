'use strict';
// Read-only with respect to cases, source clones, review state and settings.
process.env.GIT_NO_LAZY_FETCH='1';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {parseArgs}=require('node:util');
const {inside,hash}=require('./lean/artifacts');
const {inventory,inspectRun,digest}=require('./quality/audit');
const {retrieval}=require('./quality/retrieval');
const {build,writeReports}=require('./quality/report');
const ROOT=path.resolve(__dirname,'..');
const commands=['misses','quality','audit','roots','evidence','yield','simulate','report','all'];
function options(args) {
  const {values,positionals}=parseArgs({args,allowPositionals:true,options:{
    corpus:{type:'string',default:'all'},adjudications:{type:'string'},runs:{type:'string'},out:{type:'string'},json:{type:'boolean'}}});
  const command=positionals[0]||'all';
  if(positionals.length>1||!commands.includes(command)||!['main','java','all'].includes(values.corpus))
    throw Error('Usage: node scripts/review-quality.js '+commands.join('|')+' [--corpus main|java|all] [--runs id,id] [--adjudications folder] [--out new-directory] [--json]');
  const ids=values.runs?.split(',');
  if(ids?.some(id=>!/^[a-zA-Z0-9_-]+$/.test(id))) throw Error('Invalid run ID');
  return {...values,command,ids};
}

async function collect(opts) {
  const entries=[],rows=[],cards=[],problems=[],found=new Set();
  for(const [corpus,rel] of [['main','evals'],['java','evals/java-study']]) {
    if(opts.corpus!=='all'&&opts.corpus!==corpus) continue;
    const root=path.join(ROOT,rel);
    if(!fs.existsSync(root+'/cases')||!fs.existsSync(root+'/runs')) {
      problems.push({corpus,reason:'Missing local corpus'});continue;
    }
    const runs=inside(root,'runs');
    const ids=fs.readdirSync(runs,{withFileTypes:true}).filter(x=>x.isDirectory()&&
      (!opts.ids||opts.ids.includes(x.name))).map(x=>x.name).sort();
    if(opts.ids&&!ids.length) continue;
    const cases=inventory(inside(root,'cases'));
    for(const {info,c} of cases.values()) entries.push({corpus,...info,labels:c.expected,fix:c.source?.fix});
    for(const id of ids) {
      found.add(id);
      let card,dir;
      try {
        dir=inside(runs,id);
        const buf=fs.readFileSync(inside(dir,'scorecard.json'));
        card=JSON.parse(buf);
        if(!Array.isArray(card.cases)) throw Error('Bad scorecard');
        cards.push({corpus,id,sha256:hash(buf),repeats:card.repeat,stopped:card.stopped||null,
          planned:card.planned_cases?.length*card.repeat||null,observed:card.cases.length});
      } catch {problems.push({corpus,id,reason:'Invalid or missing scorecard'});continue;}
      for(const c of card.cases) {
        const row=card.id===id&&!id.includes('-INVALID-')?inspectRun(dir,card,c,cases.get(c.id),corpus):
          {run:id,case_id:c.id,corpus,repeat:c.repeat||1,config:card.config,status:'INVALID',
            issues:['Scorecard directory and ID disagree or run explicitly quarantined'],stored_cost:c.cost};
        if(row.status==='ELIGIBLE'&&row.attempts&&['simulate','misses','quality','report','all'].includes(opts.command))
          row.retrieval=await retrieval(row.attempts,row.labels);
        rows.push(row);
      }
    }
    cases.clear();
  }
  if(opts.ids?.some(id=>!found.has(id))) throw Error('Unknown run ID in selected corpus');
  if(!rows.length) throw Error('No local case runs found');
  const source=Object.fromEntries([__filename,...['analysis','audit','report','retrieval','misses','adjudication','pilot'].map(name=>path.join(__dirname,'quality',name+'.js'))]
    .map(file=>[path.basename(file),hash(fs.readFileSync(file))]));
  const adjudications=opts.adjudications?require('./quality/adjudication').load(path.resolve(opts.adjudications),rows,entries):null;
  const manifest={adjudications,version:1,source,node:process.version,command:opts.command,cards,problems,
    cases:entries.map(({labels,fix,...info})=>info),
    inputs:rows.map(r=>[r.corpus,r.run,r.case_id,r.repeat,r.artifact_digest,r.retrieval?.hashes])};
  manifest.id=digest(manifest);
  return {manifest,entries,rows};
}

function mainFolder(requested,id) {
  const parent=path.join(ROOT,'evals','review-quality');
  const out=requested?path.resolve(requested):path.join(parent,id.slice(0,16)+'-'+Date.now());
  // New directories only. Custom paths may be outside the checkout or under
  // the ignored report root. Resolve existing ancestors before writing.
  let ancestor=path.dirname(out);
  while(!fs.existsSync(ancestor)) ancestor=path.dirname(ancestor);
  const resolved=path.resolve(fs.realpathSync(ancestor),path.relative(ancestor,out));
  const under=(a,b)=>{const rel=path.relative(a,b);return !rel.startsWith('..')&&!path.isAbsolute(rel);};
  if(under(fs.realpathSync(ROOT),resolved)&&!under(parent,resolved)) throw Error('Choose a new directory under evals/review-quality or outside this checkout');
  fs.mkdirSync(path.dirname(out),{recursive:true});
  fs.mkdirSync(out);
  return out;
}
async function main(args) {
  const opts=options(args);
  const input=await collect(opts);
  const result=build(input);
  const out=mainFolder(opts.out,input.manifest.id);
  let blind=null;
  if(['quality','all','evidence','report'].includes(opts.command)) {
    const temp=fs.realpathSync(os.tmpdir());
    if(!path.relative(ROOT,temp).startsWith('..')&&!path.isAbsolute(path.relative(ROOT,temp))) throw Error('Temporary directory must be outside the checkout');
    blind=fs.mkdtempSync(path.join(temp,'arw-blind-'));
  }
  writeReports(out,blind,opts.command,input,result);
  const summary={out,blind,...result.summary};
  console.log(opts.json?JSON.stringify(summary):JSON.stringify(summary,null,2));
  if(result.baseline.status==='MISMATCH'||input.manifest.problems.length) process.exitCode=1;
}
if(require.main===module) main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={options,collect,mainFolder};
