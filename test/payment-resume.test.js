'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {tmpDir,makeRepo,write,sh} = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('arw-payment-runs-');
const {reviewPr,prepare} = require('../src/lib/pr-review');
const {prDir} = require('../src/lib/runs');
const {freezeContext} = require('../src/lib/freeze');

test('losing restricted mode blocks a PR restart before preflight or refresh', async () => {
  const {dir:checkout,head,base} = makeRepo();
  const prepared = {checkout,head,base,local:{dir:checkout},info:{title:'Ordinary change',body:''}};
  const repo = 'local/shop';
  let calls = 0;
  const stop = async () => { calls++; throw Error('unexpected worker'); };
  for (const pr of [1,2]) {
    process.env.ARW_PAYMENT_DATA = 'restricted';
    const runDir = prDir(repo,pr);
    if (pr === 1) {
      // A pre-freeze interruption still has the original run settings.
      prepare({repo,pr,prepared});
    } else {
      // An older frozen run can have no mode recorded in run.json.
      freezeContext({runDir,checkout,head,base,review:{units:[]},inputs:[],patch:'',changed:[],reviewable:[]});
    }
    const file = path.join(runDir,'run.json');
    const prior = () => fs.existsSync(file) ? fs.readFileSync(file,'utf8') : null;
    const original = prior();
    for (const refresh of [false,true]) {
      if (refresh) process.env.ARW_PAYMENT_DATA = 'auto';
      else delete process.env.ARW_PAYMENT_DATA;
      await assert.rejects(reviewPr({repo,pr,prepared,refresh,preflight:stop,executor:stop}),/ARW_PAYMENT_DATA=restricted/);
      assert.equal(calls,0);
      assert.equal(prior(),original);
    }
    process.env.ARW_PAYMENT_DATA = 'restricted';
    assert.doesNotThrow(()=>prepare({repo,pr,prepared}));
  }
  write(checkout,'new.js','ordinary();\n');
  sh(checkout,['add','--','new.js']);
  sh(checkout,['commit','-qm','New head']);
  const next = {...prepared,head:sh(checkout,['rev-parse','HEAD'])};
  delete process.env.ARW_PAYMENT_DATA;
  assert.throws(()=>prepare({repo,pr:1,prepared:next}),/ARW_PAYMENT_DATA=restricted/);
  assert.doesNotThrow(()=>prepare({repo,pr:3,prepared:next}));
});
