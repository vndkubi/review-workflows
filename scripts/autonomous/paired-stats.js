'use strict';

// One index draw selects BOTH arms and EVERY repetition of a PR (or repo).
const {mulberry32,jaccard} = require('../../src/lib/eval-stats');
const {observations}=require('./product');
const margins = {precision:0.02,recall:0.02,completion:0.01,stability:0.03};
const savings = {tokens:0.05,cost:0.05,latency:0.10};

function totals(rows) {
  let similarity = 0, pairs = 0;
  for (let i=0;i<rows.length;i++) {
    for (let j=0;j<i;j++) {
      similarity += jaccard(new Set(rows[i].findings),new Set(rows[j].findings));
      pairs++;
    }
  }
  const sum = key => rows.reduce((s,r)=>s+r[key],0);
  return [sum('tp'),sum('reported'),sum('expected'),sum('complete'),rows.length,
    similarity,pairs,sum('tokens'),sum('cost'),sum('latency'),sum('outcome')];
}
// Each metric selects a numerator and a denominator in the totals above.
const fields={precision:[0,1],recall:[0,2],completion:[3,4],stability:[5,6],
  tokens:[7,4],cost:[8,4],latency:[9,4]};
function delta(x,y,k) {
  if(Object.hasOwn(observations,k)) {
    const a=x[10]/x[4], b=y[10]/y[4];
    switch(observations[k]) {
      case 'rate': return (y[10]-x[10])/x[4];
      case 'errorRate': return (x[10]-y[10])/x[4];
      case 'lower': return a>0 ? (a-b)/a : NaN;
      case 'higher': return a>0 ? (b-a)/a : NaN;
    }
  }
  const [a,b]=fields[k];
  if (!x[b] || !y[b]) return NaN;
  if (Object.hasOwn(savings,k)) {
    // Both arms have identical counts, including failed attempts.
    return x[b]===y[b] && x[a]>0 ? (x[a]-y[a])/x[a] : NaN;
  }
  if (x[b]===y[b]) return (y[a]-x[a])/x[b];
  // Precision denominators can differ. Keep the numerator integral until
  // the final division so a value exactly on a policy boundary stays there.
  const left=BigInt(y[a])*BigInt(x[b]),right=BigInt(x[a])*BigInt(y[b]);
  return Number(left-right)/Number(BigInt(x[b])*BigInt(y[b]));
}

function interval(pairs,policy,primary) {
  const groups = new Map();
  for (const {repo,control,candidate} of pairs) {
    const key = policy.cluster === 'repo' ? repo : groups.size;
    if (!groups.has(key)) groups.set(key,[Array(11).fill(0),Array(11).fill(0)]);
    const group = groups.get(key);
    for (const [arm,rows] of [control,candidate].entries()) {
      const v = totals(rows);
      for (let k=0;k<v.length;k++) group[arm][k] += v[k];
    }
  }
  const clusters = [...groups.values()];
  const random = mulberry32(policy.seed);
  function sample(resample) {
    const a = Array(11).fill(0), b = Array(11).fill(0);
    for (let i=0;i<clusters.length;i++) {
      const [x,y] = clusters[resample ? Math.floor(random()*clusters.length) : i];
      for (let j=0;j<a.length;j++) { a[j]+=x[j]; b[j]+=y[j]; }
    }
    return [a,b];
  }
  const [a,b] = sample(false);
  const names = Object.keys(fields).filter(k => k !== 'stability' || policy.stability);
  if(Object.hasOwn(observations,primary)) names.push(primary);
  const diffs = Object.fromEntries(names.map(k=>[k,[]]));
  for (let draw=0;draw<policy.draws;draw++) {
    const [x,y] = sample(true);
    for (const k of names) {
      const d = delta(x,y,k);
      if (Number.isFinite(d)) diffs[k].push(d);
    }
  }
  const result = {};
  for (const name of names) {
    const d = diffs[name].sort((x,y)=>x-y);
    // Conservative endpoints, without rounding displayed percentages first.
    const lo = d[Math.floor((d.length-1)*0.05)], hi = d[Math.ceil((d.length-1)*0.95)];
    const est = delta(a,b,name);
    const reliable = clusters.length >= policy.minClusters && d.length === policy.draws &&
      Number.isFinite(est) && lo < hi;
    const [num,den]=fields[name]||[10,4];
    const value=v=>Number.isFinite(v[num]/v[den]) ? v[num]/v[den] : null;
    result[name] = {control:value(a),candidate:value(b),delta:Number.isFinite(est) ? est : null,
      lo:reliable ? lo : null,hi:reliable ? hi : null,valid:d.length};
  }
  return {clusters:clusters.length,prs:pairs.length,metrics:result};
}

function verdict(c,stats,frontier=false) {
  // A single-model trial cannot establish parity, even with ideal intervals.
  if (frontier) return {decision:'NOT_EVALUATED',reasons:['F_NO_AUTHORIZED_CAMPAIGN']};
  const reasons = [], m = stats.metrics;
  let rejected = false;
  const thresholds = {...c.policy.margins};
  if (!c.policy.stability) delete thresholds.stability;
  for (const [name,margin] of Object.entries(thresholds)) {
    const x = m[name];
    if (!Number.isFinite(x?.lo) || !Number.isFinite(x.hi)) reasons.push('G13_CI_'+name);
    else if (x.lo < -margin) {
      reasons.push('G11_MARGIN_'+name);
      if (x.hi < -margin) rejected = true;
    }
  }
  const x = m[c.primary];
  if (!Number.isFinite(x?.lo) || !Number.isFinite(x.hi)) reasons.push('G13_PRIMARY_CI');
  else if (x.lo < c.minimum) {
    reasons.push('G12_EFFECT');
    if (x.hi < c.minimum) rejected = true;
  }
  const missing = reasons.some(x=>x.startsWith('G13'));
  return {decision:missing ? 'INCONCLUSIVE' : rejected ? 'DISCARD' : reasons.length ? 'INCONCLUSIVE' : 'KEEP', reasons};
}

module.exports = {interval,verdict,margins,savings};
