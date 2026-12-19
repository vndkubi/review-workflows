'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const json=p=>JSON.parse(fs.readFileSync(p,'utf8'));
function cliCases() {
  const f=require('./reviewer-repo').fixture(),results=[];
  try {
    for(const study of ['B7.1','B7.5.1']) for(const mode of ['standard','deep']) {
      Object.assign(f.env,{ARW_LARGE_PR_LINES:'1',ARW_GRAPH_MCP:'on',ARW_TEST_REPLY:'b7',
        ARW_QUALITY_MODE:mode,ARW_QUALITY_STAGE:'full'});
      const id=String(results.length+1).repeat(32),attempt=path.join(f.root,'reviewer','attempts',id);
      const child=f.cli('review','--reviewer','--repo','acme/shop','--pr','7','--request-id',id,'--study',study,'--unbounded','--workers','4');
      const run=json(attempt+'/run.json'),v=json(attempt+'/review/revisions/'+run.review.context_id+'/validation.json');
      results.push({study,mode,exit:child.status,status:v.status,gaps:v.gaps,
        required:run.review.units.map(u=>[u.id,u.covers]),rows:v.quality?.rows,
        errors:v.jobs.flatMap(j=>j.errors||[]).slice(0,6)});
    }
    return results;
  } finally {
    const real=fs.realpathSync(f.dir);
    if(path.dirname(real)===fs.realpathSync(os.tmpdir()) && /^arw-rv-[a-z0-9]{6}$/i.test(path.basename(real)))
      fs.rmSync(real,{recursive:true,force:true,maxRetries:3});
  }
}
if(require.main===module) fs.writeFileSync(process.argv[2],JSON.stringify(cliCases(),null,2),{flag:'wx'});
module.exports={cliCases};
