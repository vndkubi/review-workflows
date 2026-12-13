'use strict';
// Standalone historical experiment. Never invokes an executor or publishes a review.
const fs=require('node:fs'),path=require('node:path');
const {parseArgs}=require('node:util');
const {collect,hash,inside}=require('./lean/artifacts');
const {profile}=require('./lean/profile');
const {measure,micro,integration,grep}=require('./lean/replay');
const {variants}=require('./lean/compact');
const metrics=['o200k_base','cl100k_base'];
const saving=(a,b)=>a>0?100*(1-b/a):null;

function decide({summary,local,git},repos,problems) {
  const results={};
  for (const variant of variants) {
    const checks={};
    for (const m of metrics) {
      if (!summary[m]) continue;
      const {original:a,[variant]:b}=summary[m],byRepo=new Map();
      for (const [i,x] of a.by_case.entries()) {
        const repo=repos.get(x.case);
        if (!byRepo.has(repo)) byRepo.set(repo,[0,0,0,0]);
        const totals=byRepo.get(repo),y=b.by_case[i];
        totals[0]+=x.total; totals[1]+=y.total; totals[2]+=x.grep; totals[3]+=y.grep;
      }
      const repoSavings=[...byRepo.values()].map(([a,b,c,d],i)=>({repo:[...byRepo.keys()][i],all:saving(a,b),grep:saving(c,d)}));
      checks[m]={all:saving(a.total,b.total),grep:saving(a.grep,b.grep),repoSavings};
    }
    const sufficient=metrics.every(m=>checks[m]?.repoSavings.length>=4) && local.ms[variant].n &&
      git?.first.original.n && git.repeat.original.n && !git.mismatches && git.anchors?.unchecked===0 && git.anchors.fabricated===0 && !problems.length;
    const pass=Object.values(checks).every(x=>x.all>=10 && x.grep>=35 &&
      x.repoSavings.filter(r=>r.all>=10 && r.grep>=35).length>=Math.ceil(.75*x.repoSavings.length))
      && local.ms[variant].p95<=2 && git && ['first','repeat'].every(k=>
        git[k][variant].p95<=1.05*git[k].original.p95);
    results[variant]={checks,status:!sufficient?'INCONCLUSIVE':pass?'OFFLINE_CANDIDATE':'NO_GO'};
  }
  return results;
}

async function main() {
  const {values:args}=parseArgs({options:{root:{type:'string',default:'evals/java-study'},
    'repo-root':{type:'string'},tokens:{type:'boolean'},runs:{type:'string'}}});
  const root=path.resolve(args.root),dir=path.join(root,'runs');
  const ids=args.runs?.split(',')||fs.readdirSync(dir).filter(id=>
    /-java-pilot-improvement-E3(plus)?$|-java-fast-hypothesis-h01v1-target-[AB]$/.test(id)).sort();
  if (!ids.length || new Set(ids).size!==ids.length || (!args.runs && ids.length!==4))
    throw Error('Select distinct scorecards with --runs id1,id2');
  const {runs,problems}=await collect(dir,ids);
  const profiles=runs.map(r=>profile(r,problems));
  const repos=new Map(),encodings={},groups=new Map();
  let tokenizer=null;
  if (args.tokens) {
    const lib=require('js-tiktoken');
    tokenizer=require(path.resolve(path.dirname(require.resolve('js-tiktoken')),'../package.json')).version;
    for (const m of metrics) {
      const enc=lib.getEncoding(m);
      encodings[m]=s=>enc.encode(s,[],[]).length;
    }
  }
  for (const r of runs) {
    const key=[r.card.tool_sha256,r.card.corpus_sha256].join('/');
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(r);
    for (const {c} of r.cases) {
      const bytes=fs.readFileSync(inside(root,'cases/'+c.id+'.json'));
      r.hashes.push(hash(bytes));
      const def=JSON.parse(bytes);
      const repo=def.java_eval?.repository;
      if (!repo || def.head!==c.inputs.head || def.base!==c.inputs.base) problems.push(c.id+' case mismatch');
      repos.set(c.id,repo);
    }
  }
  const experiments=[];
  for (const group of groups.values()) {
    const cases=group.flatMap(r=>r.cases);
    const data=measure(cases,encodings);
    data.ids=group.map(r=>r.id);
    data.local=micro(cases.flatMap(x=>x.jobs.flatMap(j=>j.calls.filter(grep).map(x=>x.text))));
    if (args['repo-root']) data.git=integration(cases,path.resolve(args['repo-root']),root);
    data.decision=decide(data,repos,problems);
    experiments.push(data);
  }
  const manifest={node:process.version,tokenizer,problems,created:new Date().toISOString(),
    scripts:[__filename,...['artifacts','compact','profile','replay'].map(x=>path.join(__dirname,'lean',x+'.js'))]
      .map(file=>[path.basename(file),hash(fs.readFileSync(file))]),
    runs:runs.map(({id,hashes,card})=>({id,hashes,tool:card.tool_sha256,corpus:card.corpus_sha256,
      model:card.model,config:card.config_sha256,commit:card.arw_commit}))};
  const parent=path.resolve(root,'../lean-review');
  fs.mkdirSync(parent,{recursive:true});
  const out=fs.mkdtempSync(path.join(parent,manifest.created.replace(/\D/g,'')+'-'));
  for (const [name,value] of Object.entries({manifest,profiles,experiments}))
    fs.writeFileSync(path.join(out,name+'.json'),JSON.stringify(value,null,2)+'\n');
  const report=render(profiles,experiments,problems);
  fs.writeFileSync(path.join(out,'report.md'),report);
  console.log(out,report);
  if (problems.length) process.exitCode=1;
}

function render(profiles,experiments,problems) {
  const lines=['# Lean Review offline','', 'Lỗi đối soát '+problems.length,
    '','| Run | Input | Wall (s) | MCP | Nhãn | Root | Chưa chấm | Đọc trùng giữa job / tổng dòng |',
    '|---|---:|---:|---:|---:|---:|---:|---:|'];
  for (const {id,stages,cases} of profiles) {
    const sum=f=>cases.reduce((n,x)=>n+f(x),0);
    const hits=k=>sum(x=>x.hits[k].filter(a=>a.stages.length).length)+'/'+sum(x=>x.hits[k].length);
    const total=k=>Object.values(stages).reduce((n,x)=>n+x[k],0);
    lines.push('| '+[id,total('input_tokens'),(sum(x=>x.time.wall_ms)/1000).toFixed(1),total('mcp'),
      hits('labels'),hits('roots'),sum(x=>x.hits.unlabelled),sum(x=>x.overlap.cross)+' / '+sum(x=>x.overlap.read_lines)].join(' | ')+' |');
  }
  lines.push('','## Phân bổ theo bước','','| Run | Bước | Input | Cache | MCP | Nhãn riêng | Root riêng | Lâu nhất (job) |',
    '|---|---|---:|---:|---:|---:|---:|---:|');
  for (const {id,stages,cases} of profiles) {
    for (const [stage,s] of Object.entries(stages)) {
      const count=cases.filter(({time})=>time.rows.some(r=>r.job===time.slowest && r.stage===stage)).length;
      lines.push('| '+[id.split('-').pop(),stage,s.input_tokens,s.cached_input_tokens,s.mcp,
        s.unique_labels,s.unique_roots,count].join(' | ')+' |');
    }
  }
  lines.push('','Nhãn và root riêng chỉ tính khi đúng một bước có finding khớp. Các bước phụ thuộc nhau. Không thể suy ra tác động khi bỏ bước.');
  for (const data of experiments) {
    lines.push('','## '+data.ids.join(' + '),'','Grep '+data.grep_responses+', giải mã khớp '+data.roundtrips+
      ', git local '+(data.git?data.git.samples+' lượt, lệch '+data.git.mismatches:'chưa đo'),'');
    if (data.git) {
      const a=data.git.anchors;
      lines.push('Đối soát '+a.quotes+' trích dẫn code, sai '+a.fabricated+', chưa kiểm tra được '+a.unchecked+'.','');
    }
    for (const [v,d] of Object.entries(data.decision)) {
      lines.push('- '+v+' **'+d.status+'** · p95 định dạng '+(data.local.ms[v].p95?.toFixed(4)??'?')+' ms');
      for (const [m,x] of Object.entries(d.checks))
        lines.push('  - '+m+' · giảm grep '+x.grep?.toFixed(2)+'%, toàn văn bản MCP '+x.all?.toFixed(2)+'%');
    }
  }
  return lines.concat(['','Chỉ đo phần text MCP có sẵn. Chưa đo thay đổi token model, thời gian review hay chất lượng.','']).join('\n');
}
if (require.main===module) main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={decide,render};
