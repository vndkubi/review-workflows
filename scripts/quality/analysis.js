'use strict';
const {huntUnits}=require('../../src/lib/plan');
const {span}=require('../lean/profile');

function count(groups) {
  const total=groups.size,hits=[...groups.values()].filter(g=>g.size).length;
  return {total,hits,recall:total?hits/total:null};
}
function add(map,k,ids) {
  if(!map.has(k)) map.set(k,new Set());
  for(const id of ids) map.get(k).add(id);
}

// Only a common finding suggests a merge. Never merge confirmed groups,
// even transitively. Candidate groups are a sensitivity analysis only.
function roots(labels,confirmed,proposals=[]) {
  const original=new Map(),known=new Map(),hypothesis=new Map();
  const parent=new Map(labels.map(l=>[l.id,l.id]));
  const root=id=>parent.get(id)===id?id:root(parent.get(id));
  const knownId=id=>Object.hasOwn(confirmed,id)?confirmed[id]:null;
  const links=[];
  for(const l of labels) {
    const ids=l.found?l.by:[];
    add(original,l.id,ids);
    if(knownId(l.id)) add(known,knownId(l.id),ids);
    for(const other of labels) if(l.id<other.id && ids.some(id=>other.found && other.by.includes(id)))
      links.push([l.id,other.id]);
  }
  for(const [a,b] of [...links,...proposals]) if(parent.has(a)&&parent.has(b)&&!knownId(a)&&!knownId(b))
    parent.set(root(b),root(a));
  for(const [id,ids] of original) add(hypothesis,knownId(id)?'known/'+knownId(id):'candidate/'+root(id),ids);
  return {labels:count(original),confirmed:count(known),candidate:count(hypothesis),links};
}

function precision(states) {
  const tp=states.filter(x=>x==='CONFIRMED_TP').length,fp=states.filter(x=>x==='CONFIRMED_FP').length;
  const n=states.length,unknown=n-tp-fp;
  return {tp,fp,unknown,value:tp+fp?tp/(tp+fp):null,share:n?(tp+fp)/n:null,
    range:n?[tp/n,(tp+unknown)/n]:null};
}
const valid=n=>Number.isSafeInteger(n)&&n>=0;
function metrics(rows) {
  const sum=f=>rows.every(r=>valid(f(r)))?rows.reduce((a,r)=>a+f(r),0):null;
  const input=sum(r=>r.usage?.input_tokens),cached=sum(r=>r.usage?.cached_input_tokens);
  const timed=rows.every(x=>valid(x.elapsed_ms)&&Number.isFinite(Date.parse(x.at)));
  return {calls:rows.length,repairs:rows.filter(r=>r.mode==='repair').length,input_tokens:input,
    cached_input_tokens:cached,uncached_input_tokens:input!==null&&cached!==null&&input>=cached?input-cached:null,
    output_tokens:sum(r=>r.usage?.output_tokens),elapsed_ms:sum(r=>r.elapsed_ms),
    active_ms:timed?span(rows.map(r=>({start:Date.parse(r.at)-r.elapsed_ms,end:Date.parse(r.at)}))).ms:null};
}
function matchKey(row) {
  const parts=['corpus','case_id','base','head','diff','labels_hash','tool','executor','model','effort','workload','repeat'].map(k=>row[k]);
  return row.status==='ELIGIBLE'&&row.accounting!=='MISMATCH'&&parts.every(Boolean)?JSON.stringify(parts):null;
}

function replan(files,env) {
  const variants=['on','off'].map(mode=>huntUnits(files,{...env,ARW_PLAIN_REVIEW:mode}).filter(u=>!u.plain));
  const [before,after]=variants;
  const covered=new Set(after.flatMap(u=>u.covers));
  return {extra_v0:after.length-before.length,before:before.length,after:after.length,
    uncovered:files.filter(f=>!covered.has('file:'+f)).length};
}

function stageSummary(jobs,findings,labels,confirmed) {
  const stages={},groups=new Map();
  for(const e of labels) if(Object.hasOwn(confirmed,e.id)) add(groups,confirmed[e.id],e.by);
  const source=new Map(findings.map(f=>[f.id,f.stage]));
  for(const stage of new Set([...jobs.map(j=>j.stage),...source.values()])) {
    const fs=findings.filter(f=>f.stage===stage&&f.visible);
    const sole=set=>set.size>0&&[...set].every(id=>source.get(id)===stage);
    const exclusive=labels.filter(l=>l.found&&sole(new Set(l.by))).map(l=>l.id);
    const unique=[...groups].filter(([,ids])=>sole(ids)).map(([id])=>id);
    const work=jobs.filter(j=>j.stage===stage);
    const cost=metrics(work);
    const modelNames=[...new Set(work.map(j=>j.model).filter(Boolean))];
    stages[stage]={...cost,models:modelNames,findings:fs.length,precision:precision(fs.map(f=>f.decision)),exclusive,unique,
      exclusive_roots_per_million:groups.size&&cost.input_tokens?unique.length*1e6/cost.input_tokens:null};
  }
  return stages;
}

// Model calls cannot be recovered from a counterfactual schedule. Separate
// direct observed costs from unknown downstream changes and extra V0 work.
function simulate(r) {
  const plain=r.stages.plain,red=r.stages['red team'];
  const loss=plain?.exclusive||[];
  const unknown=!r.replan||r.replan.extra_v0!==0||r.replan.assumed;
  const canSkip=!!plain&&!r.risk.length&&!unknown&&!r.replan.uncovered;
  const proposal=r.risk.length?'KEEP_OR_REQUEST_P0':canSkip?'WOULD_SKIP_P0':'NO_CHANGE';
  const shared=r.reuse.prompt_bytes&&!r.reuse.missing_prompts?
    r.reuse.shared_bytes/r.reuse.prompt_bytes:null;
  return {case_id:r.case_id,run:r.run,corpus:r.corpus,repeat:r.repeat,partition:r.partition,
    qualified:r.accounting==='MATCHED'&&r.roots.confirmed.total===r.roots.labels.total&&r.findings.every(f=>f.evidence==='VERIFIED'&&f.decision!=='UNLABELLED')&&r.coverage?.unassigned===0,
    S0:{input:r.cost.input_tokens,calls:r.cost.calls,matched:r.roots.labels.hits},
    S1:{plain_input:plain?.input_tokens??null,lost_labels:loss,lost_roots:plain?.unique||[],
      replan:r.replan,net_input_saved:null,unsafe:!!plain&&(!!loss.length||!!r.replan?.uncovered)},
    S2:{proposal,risk:r.risk,present:!!plain,net_input_saved:null,extra_v0:r.replan?.extra_v0??null,
      lost_labels:canSkip?loss:[],direct_input_at_stake:canSkip?plain.input_tokens:null},
    S3:{red_input:red?.input_tokens??null,...r.reuse,shared_prompt_fraction:shared,net_input_saved:null},
    S4:{...r.coverage,flow_alignment:r.alignment,business_only:r.labels.filter(l=>l.found&&l.by.every(id=>
      r.findings.find(f=>f.id===id)?.stage.startsWith('business/'))).map(l=>l.id)},
    S5:r.retrieval||{status:'UNKNOWN'},S6:{net_input_saved:null,requires:['S2','S3']}};
}

function gate(rows,threshold) {
  if(rows.some(r=>r.lost)) return 'REJECTED';
  if(!rows.length||rows.some(r=>!r.qualified||!valid(r.input)||!valid(r.saved)||r.saved>r.input)) return 'INCONCLUSIVE';
  const input=rows.reduce((n,r)=>n+r.input,0);
  if(!input) return 'INCONCLUSIVE';
  return rows.reduce((n,r)=>n+r.saved,0)/input>=threshold?'SHADOW_ELIGIBLE':'REJECTED';
}
function decisions(sims) {
  const withPlain=sims.filter(x=>x.S2.present);
  const losses=withPlain.filter(x=>x.S1.unsafe);
  const proposed=withPlain.filter(x=>x.S2.proposal==='WOULD_SKIP_P0');
  const red=sims.filter(x=>x.S3.red_input>0);
  const result=(id,status,reason)=>({id,status,reason});
  const blocked=(id,reason)=>result(id,'INCONCLUSIVE',reason);
  const control=withPlain.filter(x=>x.partition==='holdout');
  const adaptive=gate(control.map(x=>({input:x.S0.input,saved:x.S2.net_input_saved,
    qualified:x.qualified,lost:x.S2.lost_labels.length>0})),0.2);
  const rebuttal=gate(red.filter(x=>x.partition==='holdout').map(x=>({
    input:x.S3.red_input,saved:x.S3.net_input_saved,qualified:x.qualified,lost:x.S3.lost_verdicts>0})),0.25);
  const combined=adaptive==='SHADOW_ELIGIBLE'&&rebuttal==='SHADOW_ELIGIBLE'?
    gate(control.map(x=>({input:x.S0.input,saved:x.S6.net_input_saved,qualified:x.qualified})),0.25):'INCONCLUSIVE';
  return [
    result('S0','CONTROL','Lịch chạy đã ghi nhận'),
    losses.length?result('S1','REJECTED','Có lượt mất nhãn hoặc thiếu phạm vi V0'):
      blocked('S1','Chưa đủ căn cứ bỏ P0 toàn cục'),
    result('S2',proposed.some(x=>x.S2.lost_labels.length)?'REJECTED':adaptive,
      'Cần kiểm chứng độc lập và giảm tối thiểu 20% input sau khi tính V0 phát sinh'),
    result('S3',rebuttal,'Byte lặp không chứng minh giảm 25% input phản biện hoặc giữ đủ verdict'),
    blocked('S4','Phân công flow chưa chứng minh khả năng tìm thêm lỗi'),
    blocked('S5','Dòng đọc trùng chưa đủ chứng minh có thể loại bỏ mà giữ nguyên bằng chứng'),
    result('S6',combined,'Cần cả S2 và S3 đạt riêng, sau đó giảm ít nhất 25% input tổng')];
}

// Dynamic votes are absent from units.json. Keep the planned inventory unchanged.
function packetUnit(units, id) {
  const get = key => units instanceof Map ? units.get(key) : units?.[key];
  const planned = get(id);
  if (planned || !id?.endsWith('_vote')) return planned;
  const parent = get(id.slice(0, -5));
  return parent && require('../../src/lib/driver').voteUnitFor(parent);
}

// Anti-avoidance & retry telemetry from accepted packets and receipts.
// Returns null for zero denominators and incomplete token sums (never guesses 0).
function avoidanceTelemetry({ packets = [], units = new Map(), visible = new Set(), jobs = [] } = {}) {
  const graph = require('../../src/lib/evidence-graph');
  const ratioOrNull = (n, d) => (d > 0 ? n / d : null);
  const summarizeScope = (entries) => {
    const inContract = entries.filter((x) => x.contractMode && x.contractMode !== 'off');
    const withLinks = inContract.filter((x) => x.links);
    let empty = 0, counterAny = 0, counterGraph = 0, counterSource = 0, validSupport = 0, validCounter = 0;
    const byStatus = { LINKED: 0, PARTIAL: 0, UNAVAILABLE: 0, NOT_APPLICABLE: 0 };
    const byMode = { required: 0, optional: 0 };
    const buckets = { eq_0: { findings: 0, empty: 0 }, gt_0: { findings: 0, empty: 0 } };
    for (const x of inContract) if (Object.hasOwn(byMode, x.contractMode)) byMode[x.contractMode]++;
    for (const x of withLinks) {
      const l = x.links;
      const supports = Array.isArray(l.supports) ? l.supports : [];
      const counters = Array.isArray(l.counter_evidence) ? l.counter_evidence : [];
      const sources = Array.isArray(l.sources) ? l.sources : [];
      const isEmpty = supports.length === 0 && counters.length === 0;
      if (isEmpty) empty++;
      const hasCounterGraph = counters.length > 0;
      const hasCounterSource = sources.some((s) => s?.role === 'counter');
      if (hasCounterGraph) counterGraph++;
      if (hasCounterSource) counterSource++;
      if (hasCounterGraph || hasCounterSource) counterAny++;
      const compatible = x.compatibleIds;
      const distSupport = new Set(supports.filter((id) => compatible.has(id)));
      const distCounter = new Set(counters.filter((id) => compatible.has(id)));
      validSupport += distSupport.size;
      validCounter += distCounter.size;
      if (Object.hasOwn(byStatus, l.graph_status)) byStatus[l.graph_status]++;
      const b = x.candidateCount > 0 ? buckets.gt_0 : buckets.eq_0;
      b.findings++;
      if (isEmpty) b.empty++;
    }
    const d = withLinks.length;
    // Denominator strictly independent of whether the model populated evidence_links:
    // every finding in contract with >=1 location-compatible graph candidate is eligible.
    const eligible = inContract.filter((x) => x.candidateCount > 0);
    const linkedEligible = eligible.filter((x) => {
      const l = x.links;
      if (!l) return false;
      const ids = [...(Array.isArray(l.supports) ? l.supports : []), ...(Array.isArray(l.counter_evidence) ? l.counter_evidence : [])];
      return ids.some((id) => x.compatibleIds.has(id));
    });
    return {
      findings_total: entries.length,
      findings_in_contract: inContract.length,
      findings_with_links: d,
      links_coverage: ratioOrNull(d, inContract.length),
      eligible_findings: eligible.length,
      linked_eligible_findings: linkedEligible.length,
      linked_when_eligible_rate: ratioOrNull(linkedEligible.length, eligible.length),
      empty_graph_links: empty,
      empty_graph_rate: ratioOrNull(empty, d),
      counter_evidence_findings: counterAny,
      counter_evidence_rate: ratioOrNull(counterAny, d),
      counter_graph_rate: ratioOrNull(counterGraph, d),
      counter_source_rate: ratioOrNull(counterSource, d),
      valid_graph_ids_per_finding: {
        total: ratioOrNull(validSupport + validCounter, d),
        support: ratioOrNull(validSupport, d),
        counter: ratioOrNull(validCounter, d),
      },
      by_graph_status: byStatus,
      by_contract_mode: byMode,
      by_candidates: {
        eq_0: { ...buckets.eq_0, empty_rate: ratioOrNull(buckets.eq_0.empty, buckets.eq_0.findings) },
        gt_0: { ...buckets.gt_0, empty_rate: ratioOrNull(buckets.gt_0.empty, buckets.gt_0.findings) },
      },
    };
  };

  const findingEntries = [];
  const vCounts = { item: { total: 0, cd: 0 }, viewpoint: { total: 0, cd: 0 }, impact: { total: 0, cd: 0 } };
  for (const p of packets || []) {
    const unit = packetUnit(units, p.unit_id);
    const contract = unit?.evidence_contract;
    const contractMode = contract?.mode || null;
    const knownIds = new Set((contract?.refs || []).map((r) => r.id));
    for (const f of p.findings || []) {
      const cands = contract && contract.mode !== 'off' && Array.isArray(f.evidence)
        ? graph.candidates(f, unit)
        : [];
      const compatibleIds = new Set(cands.map((r) => r.reference));
      findingEntries.push({
        id: f.id,
        visible: visible.has(f.id),
        contractMode,
        knownIds,
        compatibleIds,
        candidateCount: cands.length,
        links: f.evidence_links || null,
      });
    }
    for (const [k, field] of [['item', 'item_verdicts'], ['viewpoint', 'viewpoint_verdicts'], ['impact', 'impact_verdicts']]) {
      for (const v of p[field] || []) {
        vCounts[k].total++;
        if (v?.verdict === 'cannot_determine') vCounts[k].cd++;
      }
    }
  }
  const overallTotal = vCounts.item.total + vCounts.viewpoint.total + vCounts.impact.total;
  const overallCd = vCounts.item.cd + vCounts.viewpoint.cd + vCounts.impact.cd;

  // Mutually-exclusive receipt classification reconciling 100% of jobs:
  // transport_mode !== 'initial' (or legacy transport modes / fresh+transport_retry)
  // is counted strictly as transport recovery, never as logical fresh full rewrite.
  const LEGACY_TRANSPORT_MODES = new Set(['resume', 'network_retry', 'rate_limited', 'context_overflow', 'context_recovery']);
  const initialJobs = [];
  const repairJobs = [];
  const freshJobs = [];
  const transportJobs = [];
  const unknownJobs = [];
  let incompleteUsage = 0;
  for (const j of jobs || []) {
    const hasInput = valid(j.usage?.input_tokens);
    if (!hasInput) incompleteUsage++;
    const isTransport = (j.transport_mode && j.transport_mode !== 'initial') ||
      (!j.transport_mode && (LEGACY_TRANSPORT_MODES.has(j.mode) || (j.mode === 'fresh' && j.transport_retry === true)));
    if (isTransport) {
      transportJobs.push(j);
      continue;
    }
    const logical = j.logical_mode || j.mode || null;
    if (logical === 'full') initialJobs.push(j);
    else if (logical === 'repair') repairJobs.push(j);
    else if (logical === 'fresh') freshJobs.push(j);
    else unknownJobs.push(j);
  }
  const sumInput = (xs) => (!xs.length ? 0 : xs.every((j) => valid(j.usage?.input_tokens)) ? xs.reduce((a, j) => a + j.usage.input_tokens, 0) : null);

  return {
    accepted: summarizeScope(findingEntries),
    visible: summarizeScope(findingEntries.filter((x) => x.visible)),
    verdicts: {
      item: { total: vCounts.item.total, cannot_determine: vCounts.item.cd, cannot_determine_rate: ratioOrNull(vCounts.item.cd, vCounts.item.total) },
      viewpoint: { total: vCounts.viewpoint.total, cannot_determine: vCounts.viewpoint.cd, cannot_determine_rate: ratioOrNull(vCounts.viewpoint.cd, vCounts.viewpoint.total) },
      impact: { total: vCounts.impact.total, cannot_determine: vCounts.impact.cd, cannot_determine_rate: ratioOrNull(vCounts.impact.cd, vCounts.impact.total) },
      overall: { total: overallTotal, cannot_determine: overallCd, cannot_determine_rate: ratioOrNull(overallCd, overallTotal) },
    },
    retries: {
      total_calls: (jobs || []).length,
      initial_calls: initialJobs.length,
      initial_input_tokens: sumInput(initialJobs),
      repair_calls: repairJobs.length,
      repair_input_tokens: sumInput(repairJobs),
      fresh_rewrite_calls: freshJobs.length,
      fresh_rewrite_input_tokens: sumInput(freshJobs),
      transport_recovery_calls: transportJobs.length,
      transport_recovery_input_tokens: sumInput(transportJobs),
      unknown_mode_calls: unknownJobs.length,
      unknown_mode_input_tokens: sumInput(unknownJobs),
      incomplete_usage_calls: incompleteUsage,
    },
  };
}

// Distinct confirmed TP roots visible in the report with verified evidence.
function adjudicatedRootHits(rows) {
  const rootsSet = new Set();
  for (const r of rows || []) {
    for (const f of r.findings || []) {
      if (f.visible && f.evidence === 'VERIFIED' && f.decision === 'CONFIRMED_TP' && f.human_root) {
        rootsSet.add(r.case_id + '/' + f.human_root);
      }
    }
  }
  return rootsSet.size;
}

// Aggregate avoidanceTelemetry across multiple eligible rows without losing null semantics.
function aggregateAvoidance(rows) {
  const items = (rows || []).map((r) => r.avoidance).filter(Boolean);
  const ratioOrNull = (n, d) => (d > 0 ? n / d : null);
  const sumNullable = (vals) => (vals.some((v) => v == null) ? null : vals.reduce((a, b) => a + b, 0));
  const mergeScope = (key) => {
    const ss = items.map((x) => x[key]).filter(Boolean);
    const sum = (f) => ss.reduce((a, s) => a + (f(s) || 0), 0);
    const total = sum((s) => s.findings_total);
    const inContract = sum((s) => s.findings_in_contract);
    const withLinks = sum((s) => s.findings_with_links);
    const empty = sum((s) => s.empty_graph_links);
    const counter = sum((s) => s.counter_evidence_findings);
    const hasEligibility = ss.length > 0 && ss.every((s) => Number.isSafeInteger(s.eligible_findings) && Number.isSafeInteger(s.linked_eligible_findings));
    const eligibleTotal = hasEligibility ? sum((s) => s.eligible_findings) : null;
    const linkedEligibleTotal = hasEligibility ? sum((s) => s.linked_eligible_findings) : null;
    return {
      findings_total: total,
      findings_in_contract: inContract,
      findings_with_links: withLinks,
      links_coverage: ratioOrNull(withLinks, inContract),
      eligible_findings: eligibleTotal,
      linked_eligible_findings: linkedEligibleTotal,
      linked_when_eligible_rate: hasEligibility ? ratioOrNull(linkedEligibleTotal, eligibleTotal) : null,
      empty_graph_links: empty,
      empty_graph_rate: ratioOrNull(empty, withLinks),
      counter_evidence_findings: counter,
      counter_evidence_rate: ratioOrNull(counter, withLinks),
    };
  };
  const vTotal = items.reduce((a, x) => a + (x.verdicts?.overall?.total || 0), 0);
  const vCd = items.reduce((a, x) => a + (x.verdicts?.overall?.cannot_determine || 0), 0);
  const rSum = (k) => items.reduce((a, x) => a + (x.retries?.[k] || 0), 0);
  return {
    rows_with_telemetry: items.length,
    accepted: mergeScope('accepted'),
    visible: mergeScope('visible'),
    verdicts_overall: { total: vTotal, cannot_determine: vCd, cannot_determine_rate: ratioOrNull(vCd, vTotal) },
    retries: {
      repair_calls: rSum('repair_calls'),
      repair_input_tokens: sumNullable(items.map((x) => x.retries?.repair_input_tokens)),
      fresh_rewrite_calls: rSum('fresh_rewrite_calls'),
      fresh_rewrite_input_tokens: sumNullable(items.map((x) => x.retries?.fresh_rewrite_input_tokens)),
      transport_recovery_calls: rSum('transport_recovery_calls'),
      transport_recovery_input_tokens: sumNullable(items.map((x) => x.retries?.transport_recovery_input_tokens)),
      incomplete_usage_calls: rSum('incomplete_usage_calls'),
    },
  };
}
module.exports={packetUnit,roots,precision,metrics,stageSummary,replan,matchKey,simulate,decisions,gate,avoidanceTelemetry,adjudicatedRootHits,aggregateAvoidance};
