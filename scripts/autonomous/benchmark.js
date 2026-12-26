'use strict';
const {sha256,sha256Value,canonicalJson} = require('../../src/lib/util');
const {check} = require('./store');
const {savings,margins,interval,verdict} = require('./paired-stats');
const {usage} = require('./capture');
const product=require('./product');

const basic = 'Review the supplied revision and approved requirements directly. Use only the allowed read-only evidence. Return one JSON array of findings with path, line, revision, trigger, impact and exact quote. Return [] when unsupported. No tools outside the read policy, planning agents, synthesis or self-grading.';
const known = x => typeof x === 'string' && x.trim() === x && x.length &&
  !/^(?:unknown|n\/?a|tbd|pending|null|none|not_run|not_measured|placeholder|missing|todo|[-?]+)$/i.test(x);
const count = x => Number.isSafeInteger(x) && x >= 0;
const positive = x => count(x) && x > 0;
const ids = xs => Array.isArray(xs) && xs.every(known) && new Set(xs).size === xs.length;
const same = (a,b) => canonicalJson(a) === canonicalJson(b);
const digest = x => typeof x === 'string' && /^(?!0+$)[a-f0-9]{64}$/.test(x);
const oid = x => typeof x === 'string' && /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x);
const key = x => canonicalJson([x.repo,x.pr]);
const arms = ['basic','b0','best','candidate'];
const comparisons = ['architecture','cumulative','incremental'];

function scope(c) {
  const {model,configuration,profile,workload,effort,readPolicy,rubric,groundTruth,holdout,cases,matching} = c;
  return sha256Value({model,configuration,profile,workload,effort,readPolicy,rubric,groundTruth,holdout,cases,matching});
}
function validate(c) {
  const need = (ok,field) => check(ok,'G01_INVALID_CONTRACT '+field);
  need(c.schema_version===2,'schema_version');
  for (const k of ['objective','hypothesis','variable','control','model','profile','effort','sampleRationale',
    'holdout','stop','rollback']) need(known(c[k]),k);
  for (const k of ['configuration','rubric','readPolicy','groundTruth']) need(digest(c[k]),k);
  need(['diff-only','approved-spec','repository'].includes(c.workload),'workload');
  need(c.matching==='blind-one-to-one-v1' && c.basicPrompt===sha256(basic),'protocol');
  need(ids(c.obligations) && c.obligations.length && ids(c.fixtures) && c.fixtures.length,'obligations');
  for (const k of ['budget','maxUses','minCases','repetitions']) need(positive(c[k]),k);
  const p = c.policy;
  need(p?.method==='paired-percentile-v1' && ['pr','repo'].includes(p.cluster) &&
    count(p.seed) && p.seed<=0xffffffff && positive(p.draws) && p.draws>=2000 && p.draws<=50000 &&
    positive(p.minClusters) && p.minClusters>=30 && c.minCases>=p.minClusters &&
    typeof p.stability==='boolean' && c.repetitions>=2 && c.repetitions%2===0,'pilot');
  for (const [k,limit] of Object.entries(margins)) {
    const m = p.margins?.[k];
    need(Number.isFinite(m) && m>=0 && m<=limit,'margin '+k);
  }
  need(Object.keys(p.margins).length===4 && positive(p.minPositive) && positive(p.minClean),'strata');
  need(Object.hasOwn(savings,c.primary) || Object.hasOwn(margins,c.primary) ||
    (c.product && Object.hasOwn(product.observations,c.primary)),'primary');
  need(c.primary!=='stability' || p.stability,'stability');
  need(Number.isFinite(c.minimum) && c.minimum>0 && c.minimum<=1 && c.minimum>=(savings[c.primary]||0),'minimum');
  need(c.primary!=='cost' || positive(c.costBudgetMicros),'cost budget');
  if (c.costBudgetMicros!==undefined) need(positive(c.costBudgetMicros),'cost budget');
  need(Array.isArray(c.cases) && c.cases.length && ids(c.cases.map(key)) &&
    ids(c.cases.map(x=>canonicalJson([x.repo,x.revision]))),'unique cases');
  for (const x of c.cases) {
    need(Object.keys(x).every(k=>['repo','pr','revision','base','spec','required'].includes(k)) &&
      known(x.repo) && known(x.pr) && oid(x.revision) &&
      (c.workload==='repository' ? x.base===null : oid(x.base) && x.base!==x.revision) &&
      (c.workload==='approved-spec' ? digest(x.spec) : x.spec===null) &&
      ids(x.required) && x.required.length,'case');
  }
  need(digest(c.pilot?.hash) && digest(c.oracle?.hash),'pilot and oracle references');
  if(c.product!==undefined) product.validate(c);
}

function preflight(c,read) {
  validate(c);
  const pilot = read(c.pilot), oracle = read(c.oracle);
  check(pilot.kind==='pilot' && known(pilot.source) && pilot.minCases===c.minCases &&
    same(pilot.policy,c.policy) && pilot.model===c.model && pilot.workload===c.workload &&
    Array.isArray(pilot.cases) && pilot.cases.length && pilot.cases.every(x=>known(x.repo) &&
      known(x.pr) && oid(x.revision) && !c.cases.some(y=>key(y)===key(x) ||
      (x.repo===y.repo && x.revision===y.revision))),'G04_PILOT_OVERLAP_OR_MISMATCH');
  check(sha256Value(oracle)===c.groundTruth && oracle.partition==='holdout' &&
    oracle.rubric===c.rubric && oracle.matching===c.matching && known(oracle.author) &&
    oracle.author!==c.model && oracle.cases?.length===c.cases.length,'G05_ORACLE');
  oracle.cases.forEach((x,i)=>{
    check(same(x.case,c.cases[i]) && ids(x.expected) && ids(x.critical) &&
      x.critical.every(id=>x.expected.includes(id)) && known(x.source),'G05_ORACLE_CASE');
  });
  if(c.product) {
    const positives=oracle.cases.filter(x=>x.expected.length).length;
    check(positives>=c.policy.minPositive&&c.cases.length-positives>=c.policy.minClean,'G13_SAMPLE');
    check(ids(pilot.cases.map(key))&&ids(pilot.cases.map(x=>canonicalJson([x.repo,x.revision]))),'G04_DUPLICATE_PILOT');
    check(pilot.tokens===c.product.pilotTokens,'G15_PILOT_USAGE');
    check(oracle.productSource===c.product.oracleSource&&oracle.primary===c.primary&&
      oracle.acceptance===c.product.acceptance,'G05_PRODUCT_ORACLE');
  }
  return oracle;
}

function offlineValid(c,offline) {
  if(c.product && (!known(offline.implementation)||!count(offline.engineeringMinutes)||
    offline.engineeringMinutes>c.product.engineeringMinutes)) return false;
  return offline.exit===0 && positive(offline.passed) && offline.failed===0 && known(offline.command) &&
    known(offline.source) && Array.isArray(offline.fixtures) && offline.fixtures.length===c.fixtures.length &&
    c.fixtures.every(id=>offline.fixtures.some(x=>x.id===id && x.verdict==='PASS' && known(x.source)));
}

function plan(c,i) {
  const rows = [];
  for (let rep=1;rep<=c.repetitions;rep++) {
    for (const [index,x] of c.cases.entries()) {
      const order = (rep+index)%2 ? arms : [...arms].reverse();
      for (const arm of order) rows.push({...x,index,rep,arm,tree:arm==='basic' ? c.basicPrompt : i[arm],
        model:c.model,effort:c.effort,readPolicy:c.readPolicy,configuration:c.configuration,
        profile:arm==='basic' ? 'direct-v1' : c.profile,workload:c.workload});
    }
  }
  return {scope:scope(c),prompt:basic,rows};
}

// Do not expose the schedule, operator run IDs, model, timing or arm to raters.
function blind(traces) {
  check(Array.isArray(traces.runs) && traces.runs.length && ids(traces.runs.map(t=>t.blind)) &&
    traces.runs.every(t=>digest(t.blind)),'G09_BLIND_IDS');
  return traces.runs.map(({blind,task,findings})=>({
    blind,repo:task.repo,pr:task.pr,revision:task.revision,findingsHash:sha256Value(findings),
    findings:findings.map(({id,path,line,quote})=>({id,path,line,quote}))
  })).sort((a,b)=>a.blind<b.blind ? -1 : 1);
}

function evaluate(c,data,i,read) {
  const reasons = new Set();
  const requireThat = (ok,code) => { if (!ok) reasons.add(code); };
  let consumed=0, costMicros=0, costKnown=true, calls=0, repairs=0;
  const totals={input:0,output:0,retries:0,failedCalls:0,incomplete:0,elapsedMs:0,
    toolMs:0,required:0,covered:0};
  const outcomes=new Set();
  const result = (decision='INCONCLUSIVE',metrics={}) => ({decision,reasons:[...reasons],metrics,
    totals,executionComplete:!Array.from(reasons).some(x=>/^G(04|08|14)/.test(x)),
    consumed,costMicros:costKnown ? costMicros : null,calls,repairs,frontier:'NOT_EVALUATED',crossModel:'NOT_EVALUATED'});
  const oracle = preflight(c,read);
  requireThat(i.scope===scope(c) && i.contractHash===sha256Value(c),'G01_SCOPE');
  requireThat([i.b0,i.best,i.candidate].every(oid) && i.best!==i.candidate,'G03_TREE');
  const load = (name,code) => {
    try {
      const obj = read(data[name]);
      if (same(obj.identity,i) && obj.kind===data.kind && ['live','simulation'].includes(obj.kind)) return obj;
    } catch { /* keep checking other evidence */ }
    reasons.add(code);
    return {};
  };
  const offline=load('offline','G07_OFFLINE'), assurance=load('assurance','G10_ASSURANCE');
  const labels=load('labels','G09_LABELS'), m=load('measurement','G08_MEASUREMENT');
  const traces=load('traces','G08_TRACES');
  if(c.product) {
    requireThat(known(assurance.regressionSource) && Array.isArray(assurance.unresolvedCritical) &&
      assurance.unresolvedCritical.length===0,'G11_CRITICAL_UNRESOLVED');
    requireThat(count(assurance.engineeringMinutes) &&
      assurance.engineeringMinutes>=offline.engineeringMinutes &&
      assurance.engineeringMinutes<=c.product.engineeringMinutes,'G15_ENGINEERING_USAGE');
    totals.engineeringMinutes=assurance.engineeringMinutes??null;
    totals.regressionSource=assurance.regressionSource||null;
  }
  requireThat(offlineValid(c,offline),'G07_FIXTURE');
  if(c.product && offlineValid(c,offline)) {
    totals.offline={implementation:offline.implementation,minutes:offline.engineeringMinutes,
      command:offline.command,passed:offline.passed,source:offline.source};
  }
  requireThat(Array.isArray(assurance.checks) && assurance.checks.length===c.obligations.length &&
    c.obligations.every(id=>assurance.checks.some(x=>x.id===id && x.status==='PASS' && known(x.source))),'G10_OBLIGATIONS');
  const schedule=plan(c,i);
  requireThat(m.schedule===sha256Value(schedule) && m.holdout===c.holdout,'G04_SCHEDULE');
  requireThat(known(labels.evaluator) && labels.evaluator!==c.model && labels.groundTruth===c.groundTruth &&
    labels.method===c.matching && labels.rubric===c.rubric,'G09_BLIND_LABELS');
  const rows = Array.isArray(m.rows) ? m.rows : [];
  const scores = Array.isArray(labels.scores) ? labels.scores : [];
  const events = Array.isArray(traces.runs) ? traces.runs : [];
  const byBlind = new Map(scores.map(x=>[x.blind,x])), byRun = new Map(events.map(x=>[x.run,x]));
  requireThat(rows.length===schedule.rows.length && ids(rows.map(x=>x.run)) && ids(rows.map(x=>x.blind)),'G14_DENOMINATOR');
  requireThat(scores.length===rows.length && byBlind.size===rows.length,'G09_DENOMINATOR');
  requireThat(events.length===rows.length && byRun.size===rows.length,'G08_DENOMINATOR');
  const positiveCases=oracle.cases.filter(x=>x.expected.length).length;
  requireThat(c.cases.length>=c.minCases && positiveCases>=c.policy.minPositive &&
    c.cases.length-positiveCases>=c.policy.minClean,'G13_SAMPLE');
  const groups=c.cases.map(()=>Object.fromEntries(arms.map(a=>[a,[]])));
  const seen = new Set(), sources = new Set();
  for (const [n,row] of rows.entries()) {
    const receipts=Array.isArray(row.receipts) ? row.receipts : [];
    if(c.product) {
      requireThat(row.status!=='interrupted','G08_INTERRUPTED');
      requireThat(receipts.length<=c.product.maxAttempts,'G15_ATTEMPT_LIMIT');
    }
    if(row.status!=='complete') totals.incomplete++;
    totals.elapsedMs=positive(row.elapsedMs)&&totals.elapsedMs!==null ? totals.elapsedMs+row.elapsedMs : null;
    let tokens=0, cost=0;
    requireThat(positive(row.attemptCount) && row.attemptCount===receipts.length,'G14_ATTEMPTS');
    for (const r of receipts) {
      const u=r.usage;
      requireThat(known(r.id) && !seen.has(r.id) && r.model===c.model &&
        ['ok','failed','interrupted'].includes(r.status) && ['initial','retry','repair'].includes(r.type),'G14_RECEIPT');
      seen.add(r.id);
      calls++;
      if (r.type==='repair') repairs++;
      if (r.type==='retry') totals.retries++;
      if (r.status!=='ok') totals.failedCalls++;
      totals.toolMs=count(r.toolMs)&&totals.toolMs!==null ? totals.toolMs+r.toolMs : null;
      for(const k of ['input','output']) totals[k]=count(u?.[k+'_tokens'])&&totals[k]!==null ?
        totals[k]+u[k+'_tokens'] : null;
      if (!count(u?.input_tokens) || !count(u?.output_tokens)) reasons.add('G14_USAGE_UNKNOWN');
      else tokens+=u.input_tokens+u.output_tokens;
      if (!count(r.costMicros)) costKnown=false;
      else cost+=r.costMicros;
    }
    consumed+=tokens;
    costMicros+=cost;
    const entry=schedule.rows[n], trace=byRun.get(row.run), score=byBlind.get(row.blind);
    if (!entry || !trace || !score) { reasons.add('G09_UNPAIRED'); continue; }
    const {arm,index,revision}=entry, truth=oracle.cases[index];
    const raw=trace.capture;
    if (data.kind==='live') {
      const direct=arm==='basic';
      requireThat(raw && raw.engine===trace.engine && known(raw.executor) &&
        !/mock|dummy|simulation|synthetic|fixture|fake|^module:/i.test(raw.executor) &&
        digest(raw.source) && !sources.has(raw.source) &&
        raw.revision===entry.revision && raw.base===entry.base && raw.spec===entry.spec && raw.model===entry.model &&
        (direct ? raw.prompt===c.basicPrompt : digest(raw.tool) && raw.tool===i.tools?.[arm]) &&
        raw.effort===c.effort &&
        ['EXECUTED_PASS','EXECUTED_FAIL','INCONCLUSIVE','ENVIRONMENT_BLOCKED','BUDGET_EXCEEDED'].includes(raw.status) &&
        (raw.status==='EXECUTED_PASS')===(row.status==='complete') &&
        same(raw.usage,usage(receipts)),'G08_NATIVE_EVIDENCE');
      if (raw) sources.add(raw.source);
    }
    requireThat(same(row.task,entry) && same(trace.task,entry),'G04_PAIR');
    requireThat(trace.kind===data.kind && trace.engine===(arm==='basic'?'direct':'arw') &&
      trace.blind===row.blind && digest(row.blind) && trace.run!==row.blind &&
      trace.status===row.status && trace.elapsedMs===row.elapsedMs && positive(row.elapsedMs) &&
      ['complete','failed','interrupted'].includes(row.status) &&
      (row.status!=='complete' || receipts.at(-1)?.status==='ok'),'G08_PROVENANCE');
    requireThat(same(trace.receipts,receipts) && trace.attemptCount===row.attemptCount,'G14_RECEIPT_MISMATCH');
    requireThat(ids(trace.covered) && entry.required.every(id=>trace.covered.includes(id)),'G10_COVERAGE');
    totals.required+=entry.required.length;
    totals.covered+=entry.required.filter(id=>trace.covered?.includes(id)).length;
    let outcome=null;
    if(Object.hasOwn(product.observations,c.primary)&&['best','candidate'].includes(arm)) {
      outcome=product.observation(c,row,score);
      requireThat(outcome!==null&&!outcomes.has(score.outcome?.id),'G09_PRODUCT_OUTCOME');
      outcomes.add(score.outcome?.id);
    }
    const findings=trace.findings;
    if (!Array.isArray(findings) || !ids(findings.map(f=>f.id)) ||
        !findings.every(f=>f.revision===revision && known(f.path) && positive(f.line) && known(f.quote))) {
      reasons.add('G18_EVIDENCE_REVISION'); continue;
    }
    const mapping=score.matches;
    if (!known(score.source) || score.findingsHash!==sha256Value(findings) || !Array.isArray(mapping) ||
        !ids(mapping.map(x=>x.finding)) || !ids(mapping.map(x=>x.label)) ||
        !mapping.every(x=>truth.expected.includes(x.label) && findings.some(f=>f.id===x.finding))) {
      reasons.add('G09_MATCHING'); continue;
    }
    const matched = mapping.map(x=>x.label);
    groups[index][arm].push({tp:matched.length,reported:findings.length,expected:truth.expected.length,
      complete:Number(row.status==='complete'),findings:findings.map(f=>f.id),matched,tokens,
      cost:costKnown ? cost : NaN,latency:row.elapsedMs,outcome});
  }
  requireThat(positive(consumed) && consumed<=c.budget,'G15_BUDGET');
  if(c.product && !known(c.product.pricing)) costKnown=false;
  if (c.costBudgetMicros!==undefined)
    requireThat(costKnown && count(costMicros) && costMicros<=c.costBudgetMicros,'G15_COST');
  if (reasons.size) return result();
  for (const [index,g] of groups.entries()) {
    for (const [k,b] of g.best.entries()) {
      if (oracle.cases[index].critical.some(x=>b.matched.includes(x) && !g.candidate[k].matched.includes(x)))
        reasons.add('G11_CRITICAL_LOSS');
    }
  }
  const metrics={};
  for (const [n,name] of comparisons.entries()) {
    const pairs=groups.map((g,j)=>({repo:c.cases[j].repo,control:g[arms[n]],candidate:g.candidate}));
    metrics[name]=interval(pairs,c.policy,name==='incremental'?c.primary:undefined);
    if(!costKnown) delete metrics[name].metrics.cost;
  }
  const decision=verdict(c,metrics.incremental);
  for (const reason of decision.reasons) reasons.add(reason);
  return result(reasons.has('G11_CRITICAL_LOSS') ? 'DISCARD' : decision.decision,metrics);
}

function render(c,data,i,result) {
  const fmt = n => Number.isFinite(n) ? String(Number(n.toFixed(8))) : 'UNKNOWN';
  const p=c.product,t=result.totals||{};
  const lines = ['# LOOP '+i.id+' — '+c.objective,'',c.hypothesis,
    ...(p?['MVP '+p.name+' · '+p.type+' · '+p.opportunity,
      'Vấn đề — '+p.problem,'Giá trị kỳ vọng — '+p.value,'Nguyên nhân — '+p.cause,
      'Dự kiến — '+p.implementation,'Thay đổi — '+(t.offline?.implementation||'UNKNOWN'),
      'Offline — '+(t.offline?.command||'UNKNOWN')+' · đạt '+fmt(t.offline?.passed)+' · '+(t.offline?.source||'UNKNOWN'),
      'Phút kỹ thuật đến khi kiểm tra offline — '+fmt(t.offline?.minutes),
      'Phút kỹ thuật đến khi đánh giá — '+fmt(t.engineeringMinutes),
      'Nguồn kiểm tra hồi quy — '+(t.regressionSource||'UNKNOWN'),
      'Tiêu chí — '+p.acceptance+' · '+p.done,
      'Nguồn đối chiếu — '+p.oracleSource+' · '+p.alternative+' · đơn vị '+p.unit,
      'Giới hạn — '+p.limitations,'Nhiễu — '+p.noise,'Chính sách thử lại — '+p.retry,
      'Ngân sách kỹ thuật đã phân bổ (phút) '+p.engineeringMinutes+' · pilot đã dùng '+p.pilotTokens+' token',
      'Bằng chứng UX — '+(p.type==='UI_UX'?'labels.scores[].outcome · human-task':'NOT_APPLICABLE'),
      'Bước tiếp — '+p.next]:[]),
    'Biến thử — '+c.variable+' · đối chứng '+c.control,
    'Model '+c.model+' · '+c.workload+' · '+c.profile+' · '+c.effort+' · '+data.kind,
    'Phạm vi '+i.scope+' · hợp đồng '+i.contractHash,
    'B (B0) '+i.b0+' · C (B*) '+i.best+' · D (candidate) '+i.candidate,
    'Holdout '+c.holdout+' · '+c.cases.length+' ca × '+c.repetitions+' lượt · oracle '+c.groundTruth,
    'Chấm mù '+c.matching+' · rubric '+c.rubric+' · cấu hình '+c.configuration,
    'Mục tiêu '+c.primary+' ≥ '+c.minimum+' · biên '+JSON.stringify(c.policy.margins),
    'Bootstrap '+c.policy.draws+' mẫu theo '+c.policy.cluster+' · seed '+c.policy.seed,
    'Cận 5% là cận dưới một phía 95%. Khoảng [5%, 95%] là CI hai phía 90%.',
    'Chất lượng dùng chênh lệch tỷ lệ D−đối chứng. Tiết kiệm dùng (đối chứng−D)/đối chứng.',
    'Chi phí tính theo phần triệu USD, độ trễ theo ms. UNKNOWN khi thiếu dữ liệu hoặc CI không tin cậy.'];
  for (const [k,title] of ['D so với A — đóng góp kiến trúc','D so với B — tích lũy','D so với C — gia tăng'].entries()) {
    const stats=result.metrics[comparisons[k]];
    lines.push('','## '+title, 'Số cụm '+(stats?.clusters ?? 'UNKNOWN'),
      '| Chỉ số | Đối chứng | D | Δ tuyệt đối | Lợi ích | Cận 5% | Cận 95% |','|---|---|---|---|---|---|---|');
    if (!stats) lines.push('Không đủ bằng chứng để so sánh.');
    for (const [name,x] of Object.entries(stats?.metrics || {})) {
      const ratio = Object.hasOwn(margins,name)||['rate','errorRate'].includes(product.observations[name]);
      const delta = x.control===null || x.candidate===null ? 'UNKNOWN' :
        ratio ? fmt(100*(x.candidate-x.control))+' pp' : fmt(x.candidate-x.control);
      lines.push('| '+[name,fmt(x.control),fmt(x.candidate),delta,
        x.control===0 && !ratio ? 'NOT_APPLICABLE' : fmt(x.delta),fmt(x.lo),fmt(x.hi)].join(' | ')+' |');
    }
    lines.push('','Δ tương đối (D−đối chứng)/đối chứng — '+Object.entries(stats?.metrics||{}).map(([name,x])=>
      name+' '+(x.control===0?'NOT_APPLICABLE':x.control===null||x.candidate===null?'UNKNOWN':
        fmt((x.candidate-x.control)/x.control))).join(', '));
    if(k!==2&&Object.hasOwn(product.observations,c.primary)) lines.push(c.primary+' NOT_MEASURED (chỉ ghép C và D)');
  }
  lines.push('','## Bằng chứng',...c.cases.map(x=>'- '+x.repo+' '+x.pr+' '+x.revision+' SPEC '+(x.spec || 'N/A')),
    ...['measurement','labels','offline','assurance','traces'].map(k=>k+' objects/'+(data[k]?.file || 'UNKNOWN')),
    'Phủ nghĩa vụ đã ghi nhận '+fmt(t.covered)+'/'+fmt(t.required)+' · không thay bằng kết luận nghiệp vụ',
    'Token vào '+fmt(t.input)+' · ra '+fmt(t.output)+' · retry '+fmt(t.retries)+' · call lỗi '+fmt(t.failedCalls),
    'Lượt không hoàn tất '+fmt(t.incomplete)+' · tổng thời gian lượt (ms) '+fmt(t.elapsedMs)+' · công cụ (ms) '+fmt(t.toolMs),
    'Hồi quy và ràng buộc — '+(result.reasons.join(', ')||'không phát hiện vi phạm trong phép đo'),
    'Tái hiện bằng node scripts/experiment.js compare '+i.id,
    'Token '+fmt(result.consumed)+' / '+c.budget+' · chi phí '+fmt(result.costMicros)+' · số lượt gọi '+fmt(result.calls)+' · sửa '+fmt(result.repairs),
    'Cross-model và Frontier — NOT_EVALUATED',
    '## Quyết định',result.decision+' '+result.reasons.join(', '),
    'Gate tại lúc lập báo cáo trước ký — BLOCKED. Kiểm tra hiện tại bằng node scripts/experiment.js gate '+i.id,
    'Điều kiện dừng — '+c.stop,'Hoàn tác — '+c.rollback,'');
  return lines.join('\n');
}

module.exports={basic,scope,validate,preflight,plan,evaluate,render,blind,offlineValid};
