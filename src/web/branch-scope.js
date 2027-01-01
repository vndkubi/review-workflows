'use strict';
const exec = require('node:util').promisify(require('node:child_process').execFile);
const {isSkipped} = require('../lib/evidence-pack');

// Git emits the raw records first, followed by numstat. Check both lists
// before assigning a deletion or rename to a directory. Paths may contain tabs.
function summarize(stdout,stderr,rows=[]) {
  const cells = stdout.split('\0');
  if (cells.pop()!=='' || stdout.includes('\uFFFD')) throw Error();
  let i = 0;
  while (cells[i]?.startsWith(':')) {
    const match = /^:[0-7]{6} [0-7]{6} [a-f0-9]+ [a-f0-9]+ ([AMDT]|R\d+)$/.exec(cells[i++]);
    if (!match) throw Error();
    const status = match[1][0];
    const before = status==='R' ? cells[i++] : null;
    const file = cells[i++];
    if (!file || (status==='R' && !before)) throw Error();
    rows.push({file,before,status});
  }
  const groups = new Map();
  let skipped=0, removed=0, binary=0, renamed=0, added=0, deleted=0;
  for (const {file,before,status} of rows) {
    const stat = /^(\d+|-)\t(\d+|-)\t([^]*)$/.exec(cells[i++]);
    if (!stat || (stat[1]==='-')!==(stat[2]==='-')) throw Error();
    if (before) {
      if (stat[3] || cells[i++]!==before || cells[i++]!==file) throw Error();
      renamed++;
    } else if (stat[3]!==file) throw Error();
    if (isSkipped(file)) skipped++;
    else if (status==='D') removed++;
    const name = file.includes('/') ? file.slice(0,file.indexOf('/')) : null;
    const group = groups.get(name) || {name,files:0,lines:0};
    group.files++;
    if (stat[1]==='-') binary++;
    else {
      added+=Number(stat[1]);
      deleted+=Number(stat[2]);
      group.lines+=Number(stat[1])+Number(stat[2]);
    }
    groups.set(name,group);
  }
  if (i!==cells.length || !Number.isSafeInteger(added+deleted)) throw Error();
  return {files:rows.length,skipped,removed,remaining:rows.length-skipped-removed,
    added,deleted,binary,renamed,warning:!!stderr,renameLimited:/rename detection was skipped/i.test(stderr),
    groups:[...groups.values()].sort((a,b)=>b.lines-a.lines || b.files-a.files)};
}

async function branchScope(dir,base,read,maven=false,references=false,java=false,extended=false) {
  const deadline = Date.now()+20000;
  const run = read || (args=>exec('git',['--no-optional-locks','--no-lazy-fetch','--no-replace-objects',
    '-c','core.fsmonitor=false',...args],{cwd:dir,windowsHide:true,maxBuffer:32*1024*1024,
    timeout:Math.max(1,deadline-Date.now()),env:{...process.env,GIT_TERMINAL_PROMPT:'0',LC_ALL:'C'}}));
  async function value(...args) {
    const {stdout,stderr} = await run(args);
    if (stderr || !stdout.trim()) throw Error();
    return stdout.trim();
  }
  async function snapshot() {
    const ref = await value('symbolic-ref','-q','HEAD');
    if (!ref.startsWith('refs/heads/')) throw Error();
    const resolve = name=>value('-c','core.warnAmbiguousRefs=true','rev-parse','--verify','--end-of-options',name+'^{commit}');
    const head = await resolve('HEAD');
    let baseRef=base, baseTip;
    try { baseTip=await resolve(base); }
    catch (e) {
      if (e.code!==128 || !/Needed a single revision/.test(e.stderr)) throw e;
      baseRef='origin/'+base;
      baseTip=await resolve(baseRef);
    }
    const merge = await value('merge-base',baseTip,head);
    if (![head,baseTip,merge].every(x=>/^[0-9a-f]{40}$/.test(x))) throw Error();
    return {branch:ref.slice(11),head,baseRef,baseTip,merge};
  }
  const pin = await snapshot();
  const diff = await run(['diff','--no-color','--no-ext-diff','--no-textconv','-M',
    '--raw','--numstat','-z',pin.merge,pin.head,'--']);
  const rows = [];
  const totals = summarize(diff.stdout,diff.stderr,rows);
  if (maven) totals.maven = await require('./branch-maven').preview(dir,pin,rows,deadline,references,java,extended);
  const current = await snapshot();
  if (Object.keys(pin).some(k=>pin[k]!==current[k])) throw Error('Branch changed');
  return {...pin,...totals};
}

module.exports = {branchScope,summarize};
