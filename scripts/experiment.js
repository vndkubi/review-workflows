#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {readJson,sha256,sha256Value} = require('../src/lib/util');
const {run,configuredModel} = require('./autonomous/controller');
const {gitAdapter} = require('./autonomous/git');
const {directory} = require('./autonomous/store');

function main(args) {
  if (!args.length || args.includes('--help')) {
    console.log(`node scripts/experiment.js [--repo ROOT] COMMAND [ID] [FILE.json]
init POLICY | put OBJECT | history | readiness
protocol | digest FILE.json | capture ARW_RUN_DIRECTORY | blind TRACES.json
register ID CONTRACT | freeze ID | plan ID | scratch ID | reserve ID BUDGET | measure ID DATA
status ID | resume ID | park ID REASON.json | offline ID REF.json | compare ID | report ID | gate ID | authorize ID SIGNATURES
commit ID | push ID | verify-remote ID | invalidate ID | cleanup ID [--dry-run|--apply]
JSON output. Exit 0 completed, 2 blocked, 1 error.`);
    return;
  }
  const repo = args[0] === '--repo' ? path.resolve(args.splice(0,2)[1]) : path.resolve(__dirname,'..');
  const command = args.shift();
  if (command==='protocol') {
    const {basic}=require('./autonomous/benchmark');
    const {margins,savings}=require('./autonomous/paired-stats');
    console.log(JSON.stringify({schema_version:2,model:configuredModel(),basic,basicPrompt:sha256(basic),
      arms:{A:'basic',B:'b0',C:'best',D:'candidate'},
      comparisons:{architecture:'D-A',cumulative:'D-B',incremental:'D-C'},
      crossModel:'NOT_EVALUATED',frontier:'NOT_EVALUATED',
      matching:'blind-one-to-one-v1',method:'paired-percentile-v1',margins,savings,
      productTypes:require('./autonomous/product').types,
      outcomes:require('./autonomous/product').observations},null,2));
    return;
  }
  if (command==='digest') {
    if (args.length!==1) throw new Error('Expected one JSON file');
    console.log(sha256Value(readJson(args[0])));
    return;
  }
  if (command==='capture' || command==='blind') {
    if (args.length!==1) throw new Error('Expected one run directory or traces file');
    const output=command==='capture' ? require('./autonomous/capture').capture(args[0]) :
      require('./autonomous/benchmark').blind(readJson(args[0]));
    console.log(JSON.stringify(output,null,2));
    return;
  }
  const id = ['init','put','history','readiness'].includes(command) ? '-' : args.shift();
  const input = ['init','put','register','reserve','measure','authorize','park','offline'].includes(command)
    ? readJson(args.shift()) : command === 'cleanup' ? {apply:args.shift() === '--apply'} : {};
  if (args.length || !id) throw new Error('Check --help');
  if (!fs.lstatSync(path.join(repo,'.git')).isDirectory()) throw new Error('Use a standalone checkout');
  const git = gitAdapter(repo);
  const root = directory(directory(repo,'runs'),'autonomous');
  const output = run(root,git,command,id,input,body=>fs.writeSync(2,body+'\n'));
  console.log(JSON.stringify(output,null,2));
  if (output.eligibility === 'BLOCKED' || (command === 'measure' && output.phase !== 'EVALUATED')) process.exitCode = 2;
}

try { main(process.argv.slice(2)); }
catch (error) {
  console.error(JSON.stringify({error:error.message,recovery:'Check status and history. Reconcile pending costs or remote SHA before retry.'}));
  process.exitCode = 1;
}
