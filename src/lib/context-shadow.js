'use strict';
const {sha256Value}=require('./util');

// Shadow only. Never rewrite the model input from this partition.
function partition(unit,anchors) {
  const facts=unit.java_review?.semantic||[];
  const changed=new Map();
  for (const a of anchors) {
    if (!changed.has(a.path)) changed.set(a.path,[]);
    changed.get(a.path).push(a);
  }
  const groups={critical:[],supporting:[],exploratory:[]};
  for(const fact of facts) {
    const ranges=changed.get(fact.file)||[];
    const critical=fact.required || !fact.id || !fact.file || !Number.isInteger(fact.line) ||
      !ranges.length || ranges.some(a=>a.start<=fact.line && a.end>=fact.line) ||
      !['READ','CALL','REFERENCE'].includes(fact.kind);
    groups[critical?'critical':fact.via||fact.origins?.length?'supporting':'exploratory'].push(sha256Value(fact));
  }
  const original=facts.map(sha256Value).sort();
  if (sha256Value(original)!==sha256Value(Object.values(groups).flat().sort())) throw Error('Selection coverage changed');
  return groups;
}

function layout(parts,stable) {
  // Keep all instruction blocks and the repair suffix intact. Only move
  // the variable run block behind the static packet policy and role.
  const [global,run,policy,role,...job]=parts;
  const ordered=stable?[global,policy,role,run,...job]:parts;
  return ordered.filter(Boolean).join('\n\n');
}
module.exports={partition,layout};
