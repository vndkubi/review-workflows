'use strict';
// Candidate invariants from literal source spans. No eval, arithmetic coercion,
// dynamic paths or trust in a model's claim that a check passed.
const { sha256Value } = require('./util');
const { redactSecrets } = require('./guard');

const forms = [
  ['bound', /^([a-z]\w*) (<=|>=|<|>|=) (-?\d+|[a-z]\w*)$/i],
  ['unique', /^([a-z]\w*) must be unique$/i],
  ['ownership', /^only (?:the )?owner (?:can|may) ([a-z]\w*)$/i],
  ['transition', /^([a-z]\w*) (becomes|transitions to|cannot become) ([a-z]\w*)$/i],
  ['idempotency', /^ignore duplicate (events|requests|payments|messages)$/i],
  ['atomicity', /^roll back all changes on failure$/i],
  ['conservation', /^sum\(([a-z]\w*)\) = ([a-z]\w*)$/i],
  ['consistency', /^([a-z]\w*) must equal ([a-z]\w*)$/i]
];

function extract(item) {
  const quote = item.evidence?.quote;
  if (!quote || item.kind==='inferred' || redactSecrets(quote).redactions.length) return [];
  const rows = [];
  for (const part of quote.split(/[;\n]/)) {
    const span = part.trim().replace(/\.$/,'');
    for (const [kind,pattern] of forms) {
      const match = pattern.exec(span);
      if(!match) continue;
      rows.push({id:'INV-'+sha256Value([item.id,rows.length,span]).slice(0,16),
        ac:item.id,kind,args:match.slice(1),span,authority:'CANDIDATE'});
    }
  }
  return rows;
}

function evaluate(rule, observation) {
  const unknown='UNKNOWN';
  if (!observation || !Array.isArray(rule?.args)) return unknown;
  const [a,b,c]=rule.args;
  const field=k=>Object.hasOwn(observation,k) ? observation[k] : undefined;
  const scalar=v=>typeof v==='string'||typeof v==='boolean'||Number.isSafeInteger(v);
  const verdict=ok=>ok?'MATCH':'MISMATCH';
  const value=field(a);
  switch(rule.kind) {
    case 'bound': {
      const limit=/^-?\d+$/.test(c)?Number(c):field(c);
      if (!Number.isSafeInteger(value)||!Number.isSafeInteger(limit)) return unknown;
      if (b==='<=') return verdict(value<=limit);
      if (b==='>=') return verdict(value>=limit);
      if (b==='>') return verdict(value>limit);
      if (b==='<') return verdict(value<limit);
      if (b==='=') return verdict(value===limit);
      return unknown;
    }
    case 'unique':
      return Array.isArray(value)&&value.every(scalar)?verdict(new Set(value).size===value.length):unknown;
    case 'ownership':
      if(field('action')!==a || field('allowed')!==true || !scalar(field('actor')) || !scalar(field('owner'))) return unknown;
      return verdict(field('actor')===field('owner'));
    case 'transition':
      if(field('before')!==a || typeof field('after')!=='string') return unknown;
      return verdict(b.toLowerCase()==='cannot become'?field('after')!==c:field('after')===c);
    case 'idempotency':
      if(field('duplicate')!==true || !Number.isSafeInteger(field('new_effects'))) return unknown;
      return verdict(field('new_effects')===0);
    case 'atomicity':
      if(field('failed')!==true || !Number.isSafeInteger(field('persisted_changes'))) return unknown;
      return verdict(field('persisted_changes')===0);
    case 'conservation':
      if (!Array.isArray(value) || !value.every(Number.isSafeInteger) || !Number.isSafeInteger(field(b))) return unknown;
      return verdict(value.reduce((n,v)=>n+BigInt(v),0n)===BigInt(field(b)));
    case 'consistency':
      return scalar(value)&&scalar(field(b))?verdict(value===field(b)):unknown;
    default: return unknown;
  }
}

function compare(rule, base, head) {
  const before=evaluate(rule,base), after=evaluate(rule,head);
  const classification = before==='UNKNOWN'||after==='UNKNOWN'?'INCONCLUSIVE':
    before==='MATCH' && after==='MISMATCH'?'POSSIBLE_REGRESSION':
    before==='MISMATCH' && after==='MATCH'?'POSSIBLE_FIX':
    after==='MATCH'?'BOTH_MATCH':'BOTH_MISMATCH';
  return {before,after,classification};
}
module.exports={extract,evaluate,compare};
