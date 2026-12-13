'use strict';
// Scores adjudicated suggestions only. The evaluator never asks a worker to grade itself.
const fs=require('node:fs');
const criteria=['correctness','preservation','simplicity','fit','verifiability'];
function score(rows) {
  if (!Array.isArray(rows)) throw Error('expected an array');
  const ids=new Set();
  let rejected=0,accepted=0,total=0,input=0,output=0,unknown=false;
  for (const row of rows) {
    if (!row.id || ids.has(row.id)) throw Error('missing or duplicate blinded id');
    ids.add(row.id);
    if (!criteria.every(k=>[0,1,2].includes(row[k]))) throw Error('incomplete rubric');
    const points=criteria.reduce((n,k)=>n+row[k],0);
    total+=points;
    if (!row.correctness || !row.preservation) rejected++;
    else if (points>=8) accepted++;
    if (![row.input_tokens,row.output_tokens].every(n=>Number.isSafeInteger(n)&&n>=0)) unknown=true;
    else { input+=row.input_tokens;output+=row.output_tokens; }
  }
  return {count:ids.size,accepted,rejected,borderline:ids.size-accepted-rejected,
    mean:ids.size?total/ids.size:null,input_per_accepted:unknown||!accepted?null:input/accepted,
    output_per_accepted:unknown||!accepted?null:output/accepted,
    sample:ids.size<20?'INSUFFICIENT':'REQUIRES_HUMAN_REVIEW'};
}
if(require.main===module) console.log(JSON.stringify(score(JSON.parse(fs.readFileSync(process.argv[2],'utf8'))),null,2));
module.exports={score};
