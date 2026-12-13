'use strict';
// Produce a reproducible evaluation plan only. No model process is started.
const {sha256Value}=require('../src/lib/util');
const {manifest}=require('./requirement-benchmark');

function prepare({ids,effort,rounds=1,seed=42,workers=1}) {
  if (!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length ||
      !ids.every(id=>typeof id==='string' && /^[a-zA-Z0-9._-]+$/.test(id))) throw Error('invalid cases');
  if (!['low','medium','high','xhigh'].includes(effort)) throw Error('pin effort');
  if (!Number.isInteger(rounds)||rounds<1||rounds>20||!Number.isInteger(workers)||workers<1||workers>8||
      !Number.isSafeInteger(seed)) throw Error('invalid study settings');
  const ab=['shadow','review'];
  const plan=[];
  for(let i=0;i<rounds;i++) {
    for(const [j,id] of ids.entries()) {
      const order=(i+j+seed)%2 ? ab.slice().reverse() : ab;
      const cells=order.map(mode=>({name:mode+'-'+(i+1)+'-'+(j+1),config:'multi-agent',
        env:{CODEX_MODEL:'gpt-6-luna',CODEX_REVIEW_MODEL:'gpt-6-luna',CODEX_JUDGE_MODEL:'gpt-6-luna',CODEX_EFFORT:effort,ARW_WORKERS:String(workers),ARW_ASSURANCE:mode}}));
      plan.push({id,round:i+1,cells});
    }
  }
  return {status:'NOT_RUN',seed,rounds,workers,effort,plan,digest:sha256Value(plan)};
}
if (require.main===module) {
  const [effort,rounds='1',...selected]=process.argv.slice(2);
  const source=manifest();
  const ids=selected.length?selected:source.pins.map(p=>p.id);
  if (ids.some(id=>!source.pins.some(p=>p.id===id && !p.errors))) throw Error('unknown or blocked case');
  const study=prepare({ids,effort,rounds:Number(rounds)});
  console.log(JSON.stringify({...study,source},null,2));
}
module.exports={prepare};
