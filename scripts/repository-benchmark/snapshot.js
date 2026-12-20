'use strict';
// Offline, local only. Keep the executable tree separate from captured (untrusted)
// answers and from scoring inputs. A digest from outside the snapshot is required.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { ROOT, loadEnv, sha256, sha256Value, readJson } = require('../../src/lib/util');

function walk(dir, visit, rel = '') {
  for (const item of fs.readdirSync(path.join(dir, rel), {withFileTypes:true})) {
    const name = rel ? rel + '/' + item.name : item.name;
    if (item.isDirectory()) walk(dir, visit, name);
    else if (item.isFile()) visit(name);
    else throw Error('Only ordinary files are allowed in a snapshot');
  }
}

function inventory(dir) {
  const result = Object.create(null);
  walk(dir, name => {
    if (name !== 'seal.json') result[name] = sha256(fs.readFileSync(path.join(dir, name)));
  });
  return result;
}

function seal(dir) {
  const bytes = JSON.stringify(inventory(dir), null, 2) + '\n';
  fs.writeFileSync(path.join(dir, 'seal.json'), bytes, {flag:'wx'});
  return sha256(bytes);
}

function verify(dir, digest) {
  const bytes = fs.readFileSync(path.join(dir, 'seal.json'));
  assert.equal(sha256(bytes), digest, 'Unexpected benchmark seal');
  assert.equal(sha256Value(inventory(dir)), sha256Value(JSON.parse(bytes)), 'Benchmark file drift');
}

// Read only host-generated artefacts under one run, never a path supplied by a model.
function stored(dir, name) {
  if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(name)) throw Error('Invalid artifact name');
  let file = dir;
  for (const part of name.split('/')) {
    if (part === '.' || part === '..') throw Error('Invalid artifact component');
    file = path.join(file, part);
    if (fs.lstatSync(file).isSymbolicLink()) throw Error('Unexpected artifact link');
  }
  return fs.readFileSync(file);
}

function sourceInputs(dir, plan) {
  const { planRepository, readUnit } = require('../../src/lib/repository-source');
  const { repositoryPrompt } = require('../../src/lib/prompts');
  const { redactSecrets } = require('../../src/lib/guard');
  const current = planRepository({dir, head:plan.ref, exclude:plan.exclude});
  assert.equal(sha256Value(current), sha256Value(plan), 'Different Git scope or partition');
  const units = current.units.map(unit => {
    const ranges = readUnit(current, unit);
    const prompt = repositoryPrompt({unit:unit.id, sha:current.sha, ranges});
    return { unit:unit.id, ranges, initial:sha256(redactSecrets(prompt).text) };
  });
  return { plan:current, units };
}

function checkConfig(config, scope) {
  const { toolDigest, policyInputs, executionManifest } = require('../../src/lib/freeze');
  assert.equal(config.scope, scope);
  assert.equal(toolDigest(), config.tool_sha256, 'Tool digest changed');
  assert.equal(sha256Value(policyInputs()), config.policy_sha256, 'Snapshot requires the same shared policy');
  assert.equal(sha256Value(executionManifest()), sha256Value(config.execution), 'Different execution settings');
  assert.equal(process.env.ARW_OUTPUT_LANGUAGE || 'English', config.language);
}

function firstPrompts(source,report) {
  if (report.evidence_mode!=='id') return new Map(source.units.map(u=>[u.unit,u.initial]));
  const {lineTable}=require('../../src/lib/repository-evidence');
  const {repositoryPrompt}=require('../../src/lib/prompts');
  const {redactSecrets}=require('../../src/lib/guard');
  return new Map(source.units.map(({unit,ranges})=>{
    const {wire}=lineTable({unit,sha:source.plan.sha,ranges},report.id,report.context_digest);
    return [unit,sha256(redactSecrets(repositoryPrompt(wire)).text)];
  }));
}

function exportEngine(dst) {
  const {policyFiles} = require('../../src/lib/freeze');
  fs.mkdirSync(path.join(dst,'engine'),{mode:0o700});
  function copy(name) {
    const file=path.join(dst,'engine',name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,stored(ROOT,name),{flag:'wx',mode:0o600});
  }
  for (const dir of ['src/lib','src/cli']) walk(path.join(ROOT,dir), name => {
    if (/\.(js|java)$/.test(name)) copy(dir+'/'+name);
  });
  for (const f of policyFiles()) copy(path.relative(ROOT,f).split(path.sep).join('/'));
  copy('package.json');
  copy('scripts/repository-benchmark/snapshot.js');
}

function captureEngine(dst) {
  const {toolDigest,policyInputs,executionManifest}=require('../../src/lib/freeze');
  const summary={tool:toolDigest(),policy:sha256Value(policyInputs()),execution:sha256Value(executionManifest())};
  fs.mkdirSync(dst,{mode:0o700});
  exportEngine(dst);
  fs.writeFileSync(path.join(dst,'index.json'),JSON.stringify(summary)+'\n',{flag:'wx'});
  return {...summary,seal:seal(dst)};
}

function capture(dst, checkout, ids) {
  if (!ids.length || new Set(ids).size !== ids.length) throw Error('Supply distinct repository run IDs');
  const { repositoryDir, readReport } = require('../../src/lib/repository-store');
  const { revisionDir } = require('../../src/lib/freeze');
  const records = ids.map(id => {
    const report = readReport(id);
    const folder = repositoryDir(id);
    const m = JSON.parse(stored(folder, 'manifest.json'));
    checkConfig(m.config, m.plan.digest);
    assert.equal(sha256Value(m.config), report.context_digest);
    assert.equal(report.context_id, report.context_digest.slice(0,16));
    assert.equal(m.config.evidence_mode,report.evidence_mode);
    assert.equal(report.scope_digest, m.plan.digest);
    const rev = revisionDir(folder, report.context_id);
    const receipts = JSON.parse(stored(rev, 'receipts.json'));
    assert.equal(sha256Value(receipts), report.receipts_sha256);
    return {report, m, rev, receipts};
  });
  const source = sourceInputs(checkout, records[0].m.plan);
  fs.mkdirSync(path.dirname(dst), {recursive:true});
  fs.mkdirSync(dst, {mode:0o700});
  function save(name, value) {
    const file = path.join(dst, name);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, Buffer.isBuffer(value) ? value : JSON.stringify(value)+'\n', {flag:'wx', mode:0o600});
  }
  exportEngine(dst);
  // No .env, user configuration, host credentials, provider logs, or checkout files.
  save('source.json', source);
  const runs = [];
  for (const {report, m, rev, receipts} of records) {
    assert.equal(sha256Value(m.plan), sha256Value(source.plan));
    const prefix = 'data/'+report.id+'/';
    const initial = firstPrompts(source,report);
    save(prefix+'manifest.json', {config:m.config, started:m.started, plan_sha256:sha256Value(m.plan)});
    save(prefix+'report.json', report);
    save(prefix+'receipts.json', receipts);
    const attempts = [];
    for (const [key, list] of Object.entries(receipts)) {
      const match = /^repository\/(U\d+)(-assessment)?\.json$/.exec(key);
      if (!match) throw Error('Unexpected packet');
      for (const [index,r] of list.entries()) {
        const name = r.attempt_dir;
        if (!/^attempts\/repository-U\d+(?:-assessment)?-[\w-]+$/.test(name)) throw Error('Unexpected attempt');
        const prompt = stored(rev,name+'/prompt.txt');
        if (!index && !match[2]) {
          assert.equal(sha256(prompt), initial.get(match[1]), 'Initial prompt differs from frozen input');
          initial.delete(match[1]);
        }
        const position = attempts.length;
        save(prefix+position+'.prompt', prompt);
        if (r.candidate_sha256) {
          const raw = stored(rev,name+'/raw-candidate.txt');
          assert.equal(sha256(raw),r.candidate_sha256);
          save(prefix+position+'.raw', raw);
        }
        if (r.output_sha256) {
          const packet = stored(rev,key);
          assert.equal(sha256(packet), r.output_sha256);
          save(prefix+key,packet);
        }
        attempts.push({key,index,position,receipt_sha256:sha256Value(r),prompt_sha256:sha256(prompt)});
      }
    }
    assert.equal(initial.size,0,'Incomplete initial dispatch');
    save(prefix+'attempts.json', attempts);
    runs.push({id:report.id, count:attempts.length, digest:report.context_digest});
  }
  const summary = {version:1, runs, scope:source.plan.digest, sha:source.plan.sha, prompts:source.units.length,
    tool:records[0].m.config.tool_sha256, policy:records[0].m.config.policy_sha256,
    execution:sha256Value(records[0].m.config.execution)};
  save('index.json', summary);
  return {...summary,seal:seal(dst)};
}

function reproduce(dir, digest, checkout) {
  verify(dir,digest);
  const summary = readJson(path.join(dir,'index.json'));
  const source = readJson(path.join(dir,'source.json'));
  for (const {id} of summary.runs) {
    const m = readJson(path.join(dir,'data',id,'manifest.json'));
    checkConfig(m.config, source.plan.digest);
  }
  const actual = sourceInputs(checkout,source.plan);
  assert.equal(sha256Value(actual),sha256Value(source),'Frozen source or prompt drift');
  return { ...summary, verified:true };
}

if (require.main === module) {
  loadEnv();
  const [cmd, dir, ...args] = process.argv.slice(2);
  if (cmd === 'capture') console.log(JSON.stringify(capture(dir,args[0],args.slice(1))));
  else if (cmd === 'engine') console.log(JSON.stringify(captureEngine(dir)));
  else if (cmd === 'verify') {
    verify(dir,args[0]);
    console.log('Verified snapshot bytes');
  } else if (cmd === 'reproduce') console.log(JSON.stringify(reproduce(dir,...args)));
  else throw Error('Expected capture <new-private-dir> <checkout> <IDs...>, verify <dir> <seal>, or reproduce <dir> <seal> <checkout>');
}
module.exports = { seal, verify, capture, reproduce };
