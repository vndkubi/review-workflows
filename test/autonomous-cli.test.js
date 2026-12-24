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
  const env = {...process.env,GIT_ALLOW_PROTOCOL:'file',GIT_TERMINAL_PROMPT:'0'};
  const git = (...args) => execFileSync('git',args,{cwd:repo,env,stdio:'pipe'});
  git('init','-q','-b','main');
  git('config','core.hooksPath',path.join(dir,'empty'));
  fs.writeFileSync(path.join(repo,'.gitignore'),'runs/\n');
  git('add','.gitignore');
  git('-c','user.email=test@example.org','-c','user.name=Fixture','commit','-qm','B0');
  function cli(cmd,input,expected=0) {
    const args = [require.resolve('../scripts/experiment'),'--repo',repo,cmd];
    if (cmd!=='init') args.push('loop');
    if (input) {
      fs.writeFileSync(path.join(dir,'input.json'),JSON.stringify(input));
      args.push('input.json');
    }
    const p = spawnSync(process.execPath,args,{env,cwd:dir,encoding:'utf8'});
    assert.equal(p.status,expected,cmd + ' ' + p.stderr + p.stdout);
    return JSON.parse(p.stdout);
  }
  cli('init',{mode:'simulation',schema_version:1,required:['correctness'],maxUses:1});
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
  assert.equal(git('rev-list','--count','HEAD').toString().trim(),'1');
});
