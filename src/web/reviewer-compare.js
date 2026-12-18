'use strict';
// Diagnostic alignment only. Never changes artifacts, gates or the strict
// reviewer-study comparator. Each canonical finding remains visible even
// when several other findings share its evidence.
function words(s) {
  return new Set((s || '').toLowerCase().match(/[\p{L}_][\p{L}\p{N}_]{3,}/gu) || []);
}
function shared(a,b) { return [...a].filter(w => b.has(w)); }
function describe(f) {
  const trigger = Object.values(f.trigger || {}).join(' ');
  const text = [f.title,f.asis,trigger].join(' ');
  const symbols = text.match(/\b(?:[a-zA-Z]+[A-Z][a-zA-Z0-9]*|[a-z]+_[a-z_]+)\b/g) || [];
  return {f,title:words(f.title),terms:words(text),trigger:words(trigger),symbols:new Set(symbols),
    evidence:f.evidence.filter(e => e.kind === 'code' && !e.repo && e.path &&
      Number.isSafeInteger(e.start_line) && e.start_line > 0 && Number.isSafeInteger(e.end_line) &&
      e.end_line >= e.start_line && [undefined,'reviewed','base','head'].includes(e.revision))};
}

function candidate(a,b) {
  const sites = new Map();
  for (const x of a.evidence) for (const y of b.evidence) {
    const base = x.revision === 'base';
    if (x.path !== y.path || base !== (y.revision === 'base')) continue;
    const line = Math.max(x.start_line,y.start_line);
    if (line > Math.min(x.end_line,y.end_line)) continue;
    const revision = base ? 'base' : 'head';
    sites.set(JSON.stringify([revision,x.path,line]),{revision,path:x.path,line});
  }
  if (!sites.size) return null;
  const titles = shared(a.title,b.title), terms = shared(a.terms,b.terms);
  const symbols = shared(a.symbols,b.symbols), triggers = shared(a.trigger,b.trigger);
  // One line can support unrelated claims. Require corroborating text and
  // either multiple locations or a distinctive shared title and symbol.
  const signal = terms.length >= 3 && titles.length >= 2 &&
    ((sites.size >= 2 && (symbols.length || triggers.length >= 2)) ||
     (titles.length >= 3 && symbols.length));
  const withdrawn = (a.f.state === 'withdrawn') !== (b.f.state === 'withdrawn');
  return {before:a.f.id,after:b.f.id,sites:[...sites.values()],symbols,titles,
    triggers:triggers.slice(0,6),strong:Boolean(signal && !withdrawn),
    reason:withdrawn ? 'Withdrawal differs' : signal ? 'Shared code and claim terms' : 'Limited overlap'};
}

function compare(before,after) {
  if (before.id === after.id || before.repo !== after.repo || before.pr !== after.pr)
    throw Error('Select distinct attempts for the same PR');
  const changes = ['head','base','patch','target','tool','conditions','scope','workers']
    .filter(k => before[k] !== after[k]);
  const aligned = ['head','base','patch'].every(k => before[k] && before[k] === after[k]);
  const canonical = row => row.findings.filter(f => f.canonical !== false).map(describe);
  const left = canonical(before), right = canonical(after);
  const pairs = [], rows = [];
  if (aligned) for (const a of left) for (const b of right) {
    const c = candidate(a,b);
    if (c) pairs.push(c);
  }
  const strong = pairs.filter(p=>p.strong);
  const countsBySide = {before:new Map(),after:new Map()};
  for (const pair of strong) for (const side of ['before','after']) {
    const counts = countsBySide[side];
    counts.set(pair[side],(counts.get(pair[side])||0)+1);
  }
  const unique = strong.filter(p=>countsBySide.before.get(p.before)===1 && countsBySide.after.get(p.after)===1);
  const matched = {before:new Set(),after:new Set()};
  for (const p of unique) {
    matched.before.add(p.before);
    matched.after.add(p.after);
    const a = left.find(x=>x.f.id===p.before).f, b = right.find(x=>x.f.id===p.after).f;
    const changed = ['severity','state','bucket'].filter(k=>a[k]!==b[k]);
    rows.push({before:a.id,after:b.id,status:changed.length?'Changed':'Repeated',changed});
  }
  for (const [side,list,other] of [['before',left,after],['after',right,before]]) {
    for (const {f} of list) {
      if (matched[side].has(f.id)) continue;
      const ambiguous = pairs.some(p=>p[side]===f.id && !matched.before.has(p.before) && !matched.after.has(p.after));
      // Only the originating task counts. A shared helper can be quoted
      // by unrelated tasks. Missing task identities are not failed tasks.
      const task = aligned && !changes.includes('scope') &&
        other.tasks.find(t=>t.unit_id===f.unit_id && t.role===f.role);
      const gap = task && task.status!=='EXECUTED_PASS' ? f.unit_id+' · '+task.status : null;
      const status = gap ? 'Coverage gap' : !task || ambiguous ?
        'Uncertain' : side==='before'?'Missing':'New';
      rows.push({[side]:f.id,status,gap});
    }
  }
  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] || 0)+1;
  const incompleteUsage = [before,after].some(x=>x.usage.tokens == null);
  return {before,after,aligned,changes,incompleteUsage,counts,
    examined:aligned ? left.length*right.length : 0,pairs,rows};
}
module.exports = { compare };
