'use strict';
// Synthetic paths share one blob. Exercise the scanner without creating 100k working files.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh } = require('../test/helpers');
const root=tmpDir('skb-bench-');
process.env.ARW_RUNS_DIR=path.join(root,'runs');
const { registry }=require('../src/lib/skb/store');
const { scan }=require('../src/lib/skb/scan');
const repos={'bench/code':{checkout:root}};
const pipe=(args,input)=>execFileSync('git',args,{cwd:root,input,encoding:'utf8',windowsHide:true}).trim();
try {
  sh(root,['init','-q','-b','main']);
  const blob=pipe(['hash-object','-w','--stdin'],'export const answer = 42;\n');
  for (const n of [100,1000,10000,100000]) {
    const tree=pipe(['mktree'],Array.from({length:n},(_,i)=>'100644 blob '+blob+'\tf'+i+'.js\n').join(''));
    const sha=sh(root,['commit-tree',tree,'-m','fixture']);
    const id='bench'+n;
    registry('init',id,{},repos);
    registry('add-source',id,{repo:'bench/code',role:'web',ref:sha},repos);
    for(const pass of ['cold','warm']) {
      const start=performance.now();
      const stats=scan(id,repos);
      if(stats.counts.INDEXED!==n || (pass==='warm' && stats.misses)) throw Error(JSON.stringify(stats));
      console.log(JSON.stringify({pass,n,ms:Math.round(performance.now()-start),peakKiB:process.resourceUsage().maxRSS,hits:stats.hits}));
    }
  }
} finally { fs.rmSync(root,{recursive:true,force:true}); }
