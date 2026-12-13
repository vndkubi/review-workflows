'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const {loadContext,planDigest} = require('../../src/lib/freeze');
const {jobStage} = require('../../src/lib/eval-yield');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');

function inside(root, rel) {
  const file = path.resolve(root,rel);
  if (!file.startsWith(root+path.sep) || !fs.realpathSync(file).startsWith(fs.realpathSync(root)+path.sep))
    throw Error('Artifact outside review directory');
  return file;
}

// One JSONL stream at a time. Keep only MCP text and arguments in process memory.
async function events(file, manifest) {
  const stream = fs.createReadStream(file);
  const digest = crypto.createHash('sha256');
  stream.on('data',chunk=>digest.update(chunk));
  const calls = [];
  let burst=false, group=0;
  const groups=new Map();
  for await (const line of readline.createInterface({input:stream,crlfDelay:Infinity})) {
    if (!line.trim()) continue;
    const {type,item} = JSON.parse(line);
    const start = type==='item.started' && item?.type==='mcp_tool_call';
    if (start) {
      if (!burst) group++;
      groups.set(item.id,group);
    }
    burst=start;
    if (type!=='item.completed' || item?.type!=='mcp_tool_call') continue;
    const result=item.result;
    calls.push({tool:item.tool,args:item.arguments,group:groups.get(item.id),
      error:!!(item.error || result?.isError),text:(result?.content||[]).map(x=>x.text||'').join('\n')});
  }
  manifest.push(digest.digest('hex'));
  return calls;
}

async function collect(root,ids) {
  root=path.resolve(root);
  const runs=[], problems=[];
  for (const id of ids) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('Invalid run ID');
    const dir=inside(root,id);
    const hashes=[];
    function read(base,rel,expected) {
      const bytes=fs.readFileSync(inside(base,rel));
      const value=hash(bytes);
      if (expected && expected!==value) throw Error('Artifact hash mismatch');
      hashes.push(value);
      return JSON.parse(bytes);
    }
    const card=read(dir,'scorecard.json');
    if (card.id!==id || !card.finished_at || card.stopped || !card.cases.length ||
        card.cases.length!==card.planned_cases.length*card.repeat) problems.push(id+' partial scorecard');
    const run={id,card,hashes,cases:[]};
    runs.push(run);
    for (const c of card.cases) {
      const key=[id,c.id,c.repeat||1].join('/');
      try {
        const base=inside(dir,c.run_dir);
        const ptr=read(base,'review/context.json');
        if (!/^[a-f0-9]+$/.test(ptr.context_id)) throw Error('Invalid context ID');
        const rev=inside(base,'review/revisions/'+ptr.context_id);
        const ctx=loadContext(base);
        const plan=read(rev,'units.json'), v=read(rev,'validation.json');
        if (ctx.context_id!==ptr.context_id || v.context_digest!==ptr.context_digest ||
            ctx.tool_sha256!==card.tool_sha256 || planDigest(plan)!==ctx.plan_sha256 ||
            ctx.source.head_sha!==c.inputs.head || ctx.source.base_sha!==c.inputs.base ||
            v.drift?.length || v.status!==c.status) throw Error('Context mismatch');
        if (!c.complete || c.status!=='EXECUTED_PASS' || c.gap) problems.push(key+' incomplete');
        const units=new Map(plan.units.map(u=>[u.id,u]));
        const evidence=[],t1Evidence=[];
        for (const ref of v.artifacts.packets) {
          const packet=read(rev,ref.path,ref.sha256);
          for (const f of packet.findings) {
            const code=f.evidence.filter(e=>e.kind==='code' && !e.repo);
            evidence.push(...code);
            if (ref.unit_id==='T1' && ref.role==='technical') t1Evidence.push(...code);
          }
        }
        const jobs=[];
        for (const [folder,name] of [[base,'plan-work/receipts.json'],[rev,'receipts.json']]) {
          if (folder===base && !fs.existsSync(path.join(base,name))) continue;
          for (const [job,list] of Object.entries(read(folder,name))) for (const r of list) {
            const calls=r.attempt_dir
              ? await events(inside(folder,r.attempt_dir+'/events.jsonl'),hashes) : [];
            if (calls.some(x=>x.group==null)) problems.push(key+' unmatched MCP event');
            if (calls.length!==Number(r.mcp_calls||0)) problems.push(key+' MCP count mismatch');
            const unit=units.get(path.basename(job,'.json'));
            jobs.push({job,stage:folder===base?'plan':jobStage(job,units),unit,r,calls});
          }
        }
        run.cases.push({key,c,jobs,units,evidence,t1Evidence,phases:read(base,'run.json').phases,validation:v});
      } catch (e) {
        problems.push(key+' '+(e.code || (e instanceof SyntaxError?'Malformed JSON':e.message)));
      }
    }
  }
  return {runs,problems};
}
module.exports={collect,hash,inside};
