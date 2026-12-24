#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {readJson} = require('../src/lib/util');
const {run} = require('./autonomous/controller');
const {gitAdapter} = require('./autonomous/git');
const {directory} = require('./autonomous/store');

function main(args) {
  if (!args.length || args.includes('--help')) {
    console.log(`node scripts/experiment.js [--repo ROOT] COMMAND [ID] [FILE.json]
init POLICY | put OBJECT | history
register ID CONTRACT | freeze ID | scratch ID | reserve ID BUDGET | measure ID DATA
status ID | resume ID | compare ID | report ID | gate ID | authorize ID SIGNATURES
commit ID | push ID | verify-remote ID | invalidate ID | cleanup ID [--dry-run|--apply]
JSON output. Exit 0 completed, 2 blocked, 1 error. See docs/autonomous/CONTROLLER.md`);
    return;
  }
  const repo = args[0] === '--repo' ? path.resolve(args.splice(0,2)[1]) : path.resolve(__dirname,'..');
  const command = args.shift();
  const id = ['init','put','history'].includes(command) ? '-' : args.shift();
  const input = ['init','put','register','reserve','measure','authorize'].includes(command)
    ? readJson(args.shift()) : command === 'cleanup' ? {apply:args.shift() === '--apply'} : {};
  if (args.length || !id) throw new Error('Check --help');
  if (!fs.lstatSync(path.join(repo,'.git')).isDirectory()) throw new Error('Use a standalone checkout');
  const git = gitAdapter(repo);
  const root = directory(directory(repo,'runs'),'autonomous');
  const output = run(root,git,command,id,input);
  console.log(JSON.stringify(output,null,2));
  if (output.eligibility === 'BLOCKED' || (command === 'measure' && output.phase !== 'EVALUATED')) process.exitCode = 2;
}

try { main(process.argv.slice(2)); }
catch (error) {
  console.error(JSON.stringify({error:error.message,recovery:'Check status and history. Reconcile pending costs or remote SHA before retry.'}));
  process.exitCode = 1;
}
