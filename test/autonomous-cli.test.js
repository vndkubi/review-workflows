'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {spawnSync,execFileSync} = require('node:child_process');
const {fixture} = require('./fixtures/autonomous');
const {artifacts} = require('../scripts/autonomous/store');

test('clean replay: CLI from another directory resumes across processes, no remote',t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'arw-cli-loop-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const repo = path.join(dir,'repo');
  fs.mkdirSync(repo);
  const env = {...process.env,GIT_ALLOW_PROTOCOL:'file',GIT_TERMINAL_PROMPT:'0',
    CODEX_MODEL:'gpt-6-luna',CODEX_REVIEW_MODEL:''};
  const git = (...args) => execFileSync('git',args,{cwd:repo,env,stdio:'pipe'});
  git('init','-q','-b','main');
  git('config','core.hooksPath',path.join(dir,'empty'));
  fs.writeFileSync(path.join(repo,'.gitignore'),'runs/\n');
  git('add','.gitignore');
  git('-c','user.email=test@example.org','-c','user.name=Fixture','commit','-qm','B0');
  function cli(cmd,input,expected=0,id='loop') {
    const args = [require.resolve('../scripts/experiment'),'--repo',repo,cmd];
    if (cmd!=='init') args.push(id);
    if (input) {
      fs.writeFileSync(path.join(dir,'input.json'),JSON.stringify(input));
      args.push('input.json');
    }
    const p = spawnSync(process.execPath,args,{env,cwd:dir,encoding:'utf8'});
    assert.equal(p.status,expected,cmd + ' ' + p.stderr + p.stdout);
    return JSON.parse(expected===1 ? p.stderr : p.stdout);
  }
  const initial=cli('init',{mode:'simulation',schema_version:1,required:['correctness'],maxUses:1});
  assert.equal(initial.model,env.CODEX_MODEL);
  cli('register',fixture(null,()=>null).contract);
  fs.writeFileSync(path.join(repo,'candidate.js'),'// sample\n');
  const {identity} = cli('freeze');
  cli('reserve',{tokens:1500});
  assert.equal(cli('resume').record.budget.usage,'UNKNOWN');
  const {put} = artifacts(path.join(repo,'runs','autonomous'));
  assert.equal(cli('measure',fixture(identity,put).data).decision,'KEEP');
  assert.equal(cli('resume').next,'report');
  assert.match(fs.readFileSync(cli('report').file,'utf8'),/Chất lượng/);
  assert.ok(cli('gate',null,2).reasons.includes('G08_SIMULATION_ONLY'));
  cli('invalidate');
  assert.equal(git('rev-list','--count','HEAD').toString().trim(),'1');

  // A new contract in the same ledger uses the four-arm protocol. Keep
  // the old experiment for history and use different revisions for v2.
  fs.unlinkSync(path.join(repo,'candidate.js'));
  const paired=require('./fixtures/paired-benchmark');
  const c=paired.contract(put,{model:initial.model});
  const runV2=(cmd,input,code=0)=>cli(cmd,input,code,'v2');
  assert.match(runV2('register',{...c,model:'unconfigured'},1).error,/G06_MODEL_NOT_ALLOWED/);
  runV2('register',c);
  fs.mkdirSync(path.join(repo,'src/lib'),{recursive:true});
  fs.writeFileSync(path.join(repo,'src/lib/new.js'),'// v2\n');
  const frozen=runV2('freeze').identity;
  assert.notEqual(frozen.tools.candidate,frozen.tools.best);
  const {schedule}=runV2('plan');
  assert.equal(schedule.rows.length,240);
  assert.ok(schedule.rows.every(x=>x.model===c.model));
  runV2('reserve',{tokens:1500});
  runV2('measure',paired.evidence(c,frozen,put));
  const comparison=runV2('compare');
  for (const key of ['architecture','cumulative','incremental'])
    assert.equal(comparison.metrics[key].clusters,30);
  assert.equal(comparison.frontier,'NOT_EVALUATED');
  assert.equal(comparison.crossModel,'NOT_EVALUATED');
  const text=fs.readFileSync(runV2('report').file,'utf8');
  assert.match(text,/D so với A/);
  assert.match(text,/NOT_EVALUATED/);
  assert.ok(runV2('gate',null,2).reasons.includes('G08_SIMULATION_ONLY'));
  assert.equal(git('rev-list','--count','HEAD').toString().trim(),'1');
});
