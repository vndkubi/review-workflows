'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tmpDir, sh, write } = require('./helpers');

function setup(t) {
  const base = tmpDir('all-source-cli-');
  t.after(() => fs.rmSync(base, {recursive:true,force:true}));
  const app = path.join(base, 'app');
  const runs = path.join(base, 'runs');
  write(app,'a.go','writeTwice(input)');
  write(app,'test/test.ts','x()');
  write(app,'b.txt','MY_RAW_SOURCE');
  sh(app, ['init','-q']);
  sh(app, ['add','--','a.go','test','b.txt']);
  sh(app, ['commit','-qm','init']);
  write(base,'repos.json',JSON.stringify({repos:{'team/app':{checkout:app}}}));
  function cli(args, offline = false) {
    const result = spawnSync(process.execPath, [require.resolve('../src/cli/arw.js'),'review',...args], {
      cwd:base, encoding:'utf8', windowsHide:true, env:{...process.env, ARW_ENV_FILE:path.join(base,'unused'),
        ARW_RUNS_DIR:runs, ARW_REPOS_FILE:path.join(base,'repos.json'), ARW_EXECUTOR:'codex',
        ARW_EXECUTOR_MODULE:offline ? path.join(base,'invalid-module') : require.resolve('./fixtures/fake-repository-executor'),
      },
    });
    assert.ifError(result.error);
    return result;
  }
  return {app,runs,cli};
}

test('dry-run shows the complete coverage plan without loading a provider, writing a run or printing source', t => {
  const {app,runs,cli} = setup(t);
  const args = ['--all-source','--local',app,'--dry-run','--exclude','test','--exclude','a.go'];
  const dry = cli([...args,'--json'],true);
  assert.equal(dry.status,0,dry.stderr);
  const p = JSON.parse(dry.stdout);
  assert.equal(p.status,'PLANNED');
  assert.equal(p.coverage.tracked,3);
  assert.equal(p.coverage.eligible,1);
  assert.equal(p.coverage.excluded,2);
  assert.equal(p.calls,0);
  assert.equal(p.minimum_calls,1);
  assert.equal(p.files[2].reason,'excluded_by_user');
  assert.doesNotMatch(dry.stdout,/MY_RAW_SOURCE|writeTwice/);
  assert.equal(fs.existsSync(runs),false);
  assert.match(cli(args,true).stdout,/0 model calls/);
});

test('mapped preview pins scope, a budgeted review resumes in the same directory, no PR is created', t => {
  const {app,runs,cli} = setup(t);
  const args = ['--all-source','--repo','team/app','--json'];
  const preview = cli([...args,'--dry-run'],true);
  assert.equal(preview.status,0,preview.stderr);
  const p = JSON.parse(preview.stdout);
  const start = cli([...args,'--expected-scope',p.scope_digest,'--max-calls','1']);
  assert.equal(start.status,1,start.stderr);
  const partial = JSON.parse(start.stdout);
  assert.equal(partial.status,'BUDGET_EXCEEDED');
  assert.equal(partial.usage.calls,1);
  assert.equal(partial.finding_count,1);
  const resume = cli([...args,'--continue-from',partial.id,'--max-calls','1']);
  assert.equal(resume.status,0,resume.stderr);
  const finished = JSON.parse(resume.stdout);
  assert.equal(finished.status,'EXECUTED_PASS');
  assert.equal(finished.usage.calls,2);
  assert.equal(finished.id,partial.id);
  assert.ok(fs.existsSync(path.join(runs,'repositories',finished.id,'report.md')));
  assert.equal(fs.existsSync(path.join(runs,'prs')),false);
  write(app,'a.go','changed()');
  sh(app,['commit','-qam','move head']);
  const stale = cli([...args,'--expected-scope',p.scope_digest]);
  assert.equal(stale.status,2,stale.stdout);
  assert.match(stale.stderr,/scope changed/i);
  assert.equal(fs.readdirSync(path.join(runs,'repositories')).length,1);
});

test('repository mode refuses PR options, invalid parameters and ambiguous preview flags before loading a provider', t => {
  const {cli,app,runs} = setup(t);
  for (const tail of [['--pr','11'],['--repo','team/app'],['--base','main'],['--workers','9'],['--max-calls','0'],
    ['--repository-evidence','unlisted'],['--repository-evidence','id','--repository-evidence','quote'],
    ['--head','main','--head','HEAD'],['--continue-from','../../app'],['--dry-run=true'],['--dry-run','--max-calls','1']]) {
    const refused = cli(['--all-source','--local',app,...tail],true);
    assert.equal(refused.status,2,refused.stdout);
    assert.doesNotMatch(refused.stderr,/invalid-module/);
  }
  const unrelated = cli(['--repo','team/app','--pr','1','--dry-run'],true);
  assert.equal(unrelated.status,2);
  assert.doesNotMatch(unrelated.stderr,/invalid-module/);
  const invalidMode = cli(['--repo','team/app','--pr','1','--repository-evidence','id'],true);
  assert.equal(invalidMode.status,2);
  assert.doesNotMatch(invalidMode.stderr,/invalid-module/);
  assert.equal(fs.existsSync(runs),false);
});

test('repository CLI binds the evidence mode to the actual dispatch, without changing scope',t=>{
  const {app,runs,cli}=setup(t);
  const args=['--all-source','--local',app,'--json'];
  const old=JSON.parse(cli([...args,'--dry-run'],true).stdout);
  assert.equal(old.evidence_mode,'literal');
  for(const mode of ['id','quote']) {
    const opts=[...args,'--repository-evidence',mode];
    const preview=JSON.parse(cli([...opts,'--dry-run'],true).stdout);
    assert.equal(preview.evidence_mode,mode);
    assert.equal(preview.scope_digest,old.scope_digest);
    const done=cli([...opts,'--expected-scope',old.scope_digest]);
    assert.equal(done.status,0,done.stderr);
    const record=JSON.parse(done.stdout);
    assert.equal(record.evidence_mode,mode);
    assert.equal(record.usage.calls,2);
    const report=fs.readFileSync(path.join(runs,'repositories',record.id,'report.md'),'utf8');
    assert.ok(report.includes('Evidence mode · '+mode));
    assert.ok(report.includes('writeTwice'));
  }
});
