'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {roots,precision,matchKey,simulate,decisions,adjudicatedRootHits,aggregateAvoidance}=require('./analysis');
const {digest}=require('./audit');
const key=r=>[r.corpus,r.case_id||r.id].join('/');
const tally=(xs,fn)=>Object.fromEntries([...new Set(xs.map(fn))].map(k=>[k,xs.filter(x=>fn(x)===k).length]));
const sum=(xs,f)=>xs.every(x=>Number.isFinite(f(x)))?xs.reduce((n,x)=>n+f(x),0):null;
const modes=['raw-prompt','free-review','multi-agent'];
const historical=['20261201-225241Z-x1x2-48h-raw-high','20261201-231328Z-x1x2-48h-thin-arw-p0','20261202-003908Z-x1x2-48h-multi-phase1'];
const apps=['appsmith-4f8e9918','appsmith-817d146c','appsmith-clean-7086d6a9','appsmith-clean-79c8e72f'];


// Retrospective checks are never an independent holdout. All variants of a
// case (including the Java study copy) stay together, even across repeats.
const development=new Set([...apps,'martian-sentry-5','martian-sentry-80168',
  'martian-keycloak-36880','mindustry-bfa31bf1','mindustry-4c053138']);
function partition(entry) {
  return development.has(entry.id)?'development':'retrospective';
}

function inventoryStats(rows,sims) {
  const result=[];
  for(const corpus of new Set(rows.map(r=>r.corpus))) {
    const selected=rows.filter(r=>r.corpus===corpus);
    const plans=sims.filter(x=>x.corpus===corpus);
    const plain=plans.filter(x=>x.S2.present);
    const lost=plain.filter(x=>x.S1.lost_labels.length);
    const retrieval=plans.filter(x=>x.S5.status==='OBSERVED');
    const red=plans.filter(x=>x.S3.red_input>0&&!x.S3.missing_prompts);
    const exclusive=new Set(lost.flatMap(x=>x.S1.lost_labels.map(l=>x.case_id+'/'+l)));
    const gaps=selected.filter(r=>r.status!=='ELIGIBLE');
    result.push({corpus,plain:plain.length,lost_runs:lost.length,lost_labels:[...exclusive],
      extra_v0:plain.filter(x=>x.S1.replan?.extra_v0>0).length,
      missing_v0:plain.filter(x=>x.S1.replan?.uncovered>0).length,
      hypothetical_skips:plain.filter(x=>x.S2.proposal==='WOULD_SKIP_P0').length,
      red_cases:red.length,shared_bytes:sum(red,x=>x.S3.shared_bytes),red_prompt_bytes:sum(red,x=>x.S3.prompt_bytes),
      observed_retrieval:retrieval.length,within:sum(retrieval,x=>x.S5.within),read_lines:sum(retrieval,x=>x.S5.lines),
      excluded:gaps.length,known_excluded_input:gaps.reduce((n,r)=>n+(r.cost?.input_tokens??r.stored_cost?.input_tokens??0),0),
      unknown_excluded_input:gaps.filter(r=>(r.cost?.input_tokens??r.stored_cost?.input_tokens)==null).length,
      partitions:tally(plans,x=>x.partition)});
  }
  return result;
}

function highlights(stats,mappings,baseline) {
  const out=['## Kết quả kiểm chứng','',
    'Đối chiếu Appsmith lịch sử đạt trạng thái '+baseline.status+'. Các giá trị này đo mức khớp nhãn. Chúng không xác nhận số lỗi độc lập.'];
  for(const x of stats) {
    const pairs=mappings.filter(m=>m.case.startsWith(x.corpus+'/')).flatMap(m=>m.candidates.filter(p=>p.observations));
    out.push('','### '+x.corpus,'',
      '- Có '+pairs.length+' cặp nhãn cùng khớp ít nhất một finding. Giữ nguyên từng nhãn cho đến khi được duyệt.',
      '- Trong '+x.plain+' lượt có P0, '+x.lost_runs+' lượt có nhãn chỉ P0 tìm thấy. Có '+x.lost_labels.length+' cặp case và nhãn riêng biệt.',
      '- Mô phỏng có '+x.extra_v0+' lượt cần thêm V0 và '+x.missing_v0+' lượt thiếu phạm vi V0. Đề xuất bỏ P0 ở '+x.hypothetical_skips+' lượt.',
      '- Trong '+x.red_cases+' lượt có đủ prompt phản biện, phát hiện '+x.shared_bytes+' byte trích dẫn lặp giữa các nhóm đủ điều kiện trên '+x.red_prompt_bytes+' byte prompt. Chưa đo phần việc đọc thêm của model.',
      '- Có '+x.observed_retrieval+' lượt đủ log MCP. Trong đó '+x.within+' trên '+x.read_lines+' dòng đọc được lặp trong cùng attempt.',
      '- Loại '+x.excluded+' lượt khỏi đối chiếu. Tổng input ghi nhận được trên lượt bị loại là '+x.known_excluded_input+' token, còn '+x.unknown_excluded_input+' lượt chưa có số liệu.');
  }
  return out;
}

function compare(rows) {
  const groups=new Map();
  for(const r of rows) {
    const id=matchKey(r);
    if(!id) continue;
    const k=digest([id,r.grading||null]);
    if(!groups.has(k)) groups.set(k,[]);
    groups.get(k).push(r);
  }
  const pairs=[];
  for(const [k,group] of groups) for(let i=0;i<group.length;i++) for(const b of group.slice(i+1)) {
    const a=group[i];
    if(a.run===b.run||(a.config===b.config&&a.quality===b.quality)) continue;
    const hits=r=>r.labels.filter(e=>e.found).map(e=>e.id);
    const left=hits(a),right=hits(b);
    pairs.push({key:k,corpus:a.corpus,case_id:a.case_id,repeat:a.repeat,left:a.run,right:b.run,
      left_only:left.filter(x=>!right.includes(x)),right_only:right.filter(x=>!left.includes(x)),
      quality:[a.quality,b.quality],config:[a.config,b.config],flags:[a.flags,b.flags],workload:a.workload});
  }
  return pairs;
}

function baseline(rows) {
  if(!historical.every(id=>rows.some(r=>r.run===id))) return {status:'NOT_SELECTED',results:[]};
  const results=[],issues=[];
  for(const [i,run] of historical.entries()) {
    const xs=rows.filter(r=>r.run===run&&apps.includes(r.case_id)&&r.repeat===1);
    if(xs.length!==4||xs.some(x=>!matchKey(x)||x.accounting!=='MATCHED'||x.workload!=='diff')) {
      issues.push(run+' incomplete or incompatible');continue;
    }
    const stageCost=k=>sum(xs,r=>r.stages[k]?.input_tokens??0);
    const row={run,config:modes[i],hits:sum(xs,r=>r.roots.labels.hits),expected:sum(xs,r=>r.roots.labels.total),
      matched_findings:sum(xs,r=>r.findings.filter(f=>f.visible&&f.labels.length).length),
      input:sum(xs,r=>r.cost.input_tokens),uncached:sum(xs,r=>r.cost.uncached_input_tokens),
      output:sum(xs,r=>r.cost.output_tokens),calls:sum(xs,r=>r.cost.calls),
      wall_ms:sum(xs,r=>r.wall_ms),plain:stageCost('plain'),red_team:stageCost('red team')};
    if(row.hits!==[2,2,4][i]||row.expected!==5||row.input!==[1068552,4511311,10846721][i]||
       row.calls!==[4,12,47][i]||xs.some(r=>r.config!==modes[i])||
       (i===2&&(row.plain!==4751361||row.red_team!==2137856||row.matched_findings!==3))) issues.push(run+' baseline drift');
    results.push(row);
  }
  for(const id of apps) {
    const keys=rows.filter(r=>historical.includes(r.run)&&r.case_id===id).map(matchKey);
    if(keys.length!==3||new Set(keys).size!==1) issues.push('Unmatched '+id);
  }
  return {status:issues.length?'MISMATCH':'PASS',issues,results};
}

function suggest(entry,rows) {
  const candidates=[];
  const labels=entry.labels.filter(e=>e.excluded===undefined);
  for(const a of labels) for(const b of labels) if(a.id<b.id) {
    const reasons=[];
    const same=rows.filter(r=>{
      const left=r.labels.find(l=>l.id===a.id),right=r.labels.find(l=>l.id===b.id);
      return left?.by.some(id=>right?.by.includes(id));
    });
    if(same.length) reasons.push('common_finding');
    if(a.path&&a.path===b.path&&entry.fix) reasons.push('same_file_and_fix');
    if(a.path&&a.path===b.path&&a.lines&&b.lines&&a.lines[0]<=b.lines[1]&&b.lines[0]<=a.lines[1]) reasons.push('overlap');
    if(a.root_cause_id&&a.root_cause_id===b.root_cause_id) reasons.push('confirmed');
    if(reasons.length) candidates.push({ids:[a.id,b.id],reasons,observations:same.length,
      status:reasons.includes('confirmed')?'CONFIRMED':'REVIEW_REQUIRED'});
  }
  return {case:key(entry),labels_hash:entry.labels_hash,confirmed:entry.confirmed,candidates};
}

function build({entries,rows,manifest}) {
  const eligible=rows.filter(r=>r.status==='ELIGIBLE'&&r.labels);
  const mappings=entries.map(e=>suggest(e,eligible.filter(r=>key(r)===key(e))));
  const entriesByKey=new Map(entries.map(e=>[key(e),e]));
  const groups=new Map(mappings.map(m=>[m.case,m]));
  for(const r of eligible) {
    const map=groups.get(key(r));
    const links=map.candidates.filter(p=>p.reasons.includes('common_finding')).map(p=>p.ids);
    r.roots=roots(r.labels,map.confirmed,links);
    // All archived cases are development-visible. Reserve genuinely new
    // cases for future confirmation rather than relabelling repeats as holdout.
    r.partition=partition(entriesByKey.get(key(r)));
  }
  for(const r of eligible) for(const f of r.findings){
    if(f.decision!=='CONFIRMED_TP'||f.human_root||!f.labels?.length) continue;
    const roots=new Set(f.labels.map(id=>groups.get(key(r)).confirmed[id]));
    if(roots.size===1&&[...roots][0]) f.human_root=[...roots][0];
  }
  const pairs=compare(eligible),control=baseline(rows);
  const sims=eligible.filter(r=>r.config==='multi-agent').map(simulate);
  const gates=decisions(sims);
  if(control.status==='MISMATCH') for(const g of gates) if(g.status==='SHADOW_ELIGIBLE') g.status='INCONCLUSIVE';
  const queue=[],corpora={};
  const cohorts=new Map();
  for(const r of eligible) {
    const k=digest([r.corpus,r.workload,r.tool,r.model,r.executor,r.effort,r.config,r.quality,r.flags,r.labels_hash,r.case_id]);
    if(!cohorts.has(k)) cohorts.set(k,[]);
    cohorts.get(k).push(r);
  }
  for(const e of eligible) for(const f of e.findings) {
    if(f.decision!=='UNLABELLED') continue;
    const other=eligible.filter(r=>r.config!==e.config&&matchKey(e)&&matchKey(r)===matchKey(e)&&e.grading===r.grading);
    const unique=other.length&&!other.some(r=>r.findings.some(g=>g.fingerprint===f.fingerprint));
    const control=!entriesByKey.get(key(e)).labels.length;
    const priority=(['P1','P2'].includes(f.severity)?4:0)+(unique?2:0)+(control?1:0);
    queue.push({r:e,f,priority,control});
  }
  for(const corpus of new Set(entries.map(x=>x.corpus))) {
    const cases=entries.filter(c=>c.corpus===corpus),all=rows.filter(r=>r.corpus===corpus);
    const ok=eligible.filter(r=>r.corpus===corpus),visible=ok.flatMap(r=>r.findings.filter(f=>f.visible));
    const legacyHits=sum(ok,r=>r.sensitivity?.legacy_label_hits??r.labels?.filter(l=>l.found).length??0);
    const sensitiveHits=sum(ok,r=>r.sensitivity?.sensitive_hits??0);
    const adjudicatedRoots=adjudicatedRootHits(ok);
    const avoidance=aggregateAvoidance(ok);
    corpora[corpus]={cases:cases.length,expected:sum(cases,e=>e.labels.length),
      excluded_labels:sum(cases,e=>e.labels.filter(l=>l.excluded!==undefined).length),
      mapped:sum(cases,e=>Object.keys(e.confirmed).length),missing_diff:cases.filter(c=>!c.diff).length,
      runs:manifest.cards.filter(x=>x.corpus===corpus).length,status:tally(all,r=>r.status),
      accounting:tally(all,r=>r.accounting||'UNAVAILABLE'),evidence:tally(visible,f=>f.evidence),
      precision:precision(visible.map(f=>f.decision)),visible:visible.length,
      recall_audit:{legacy_label_hits:legacyHits,sensitive_hits:sensitiveHits,adjudicated_root_hits:adjudicatedRoots},
      avoidance,
      review_queue:queue.filter(q=>q.r.corpus===corpus).length};
  }
  const spread=[...cohorts].map(([id,rs])=>({id,case:key(rs[0]),runs:rs.map(r=>[r.run,r.repeat]),
    min_hits:Math.min(...rs.map(r=>r.roots.labels.hits)),max_hits:Math.max(...rs.map(r=>r.roots.labels.hits))}));
  const stats=inventoryStats(rows,sims);
  const pilot=require('./pilot').pilot(rows);
  const summary={pilot:pilot.status,adjudicated:manifest.adjudications?.count||0,corpora,stats,baseline:control.status,pairs:pairs.length,simulations:sims.length,
    decisions:gates.map(g=>g.id+' '+g.status),problems:manifest.problems.length};
  return {summary,pilot,queue,mappings,baseline:control,pairs,sims,gates,spread};
}
function writeReports(out,blind,cmd,{manifest,rows},result) {
  const write=(name,data,base=out)=>fs.writeFileSync(path.join(base,name),
    (typeof data==='string'?data:JSON.stringify(data,null,2))+'\n',{flag:'wx',mode:0o600});
  const {summary,queue,mappings,baseline,pairs,sims,gates,spread}=result;
  const include=name=>['all','quality','report',name].includes(cmd);
  const identity=r=>({corpus:r.corpus,run:r.run,case_id:r.case_id,repeat:r.repeat,status:r.status});
  if(include('misses')){
    require('./misses').reports(rows,write,identity);
    write('quality-gates.json',result.pilot);
  }
  write('manifest.json',manifest);
  write('corpus-audit.json',rows.map(({findings,stages,labels,roots,...audit})=>audit));
  if(include('roots')) write('root-cause-candidates.json',{mappings,
    scores:rows.filter(r=>r.roots).map(r=>({...identity(r),scores:r.roots,labels:r.labels}))});
  if(include('yield')) {
    write('stage-yield.json',rows.map(r=>({...identity(r),workload:r.workload,model:r.model,
      config:r.config,tool:r.tool,cost:r.cost,stages:r.stages,coverage:r.coverage,rebuttal:r.rebuttal})));
    const lines=['# Hiệu quả từng stage','','Tách từng run và repeat. Các dòng bị loại chỉ dùng kiểm kê chi phí. Thời gian hoạt động là hợp các khoảng gọi model, không phải đường găng.','',
      '|Run|Case|Repeat|Trạng thái|Stage|Calls|Input|Chưa cache|Output|Nhãn riêng|Root riêng|',
      '|---|---|---|---|---|---|---|---|---|---|---|'];
    for(const r of rows) for(const [stage,x] of Object.entries(r.stages||{}))
      lines.push('|'+[r.run,r.case_id,r.repeat,r.status,stage,x.calls,x.input_tokens??'?',x.uncached_input_tokens??'?',x.output_tokens??'?',
        r.roots?x.exclusive.join(','):'?',r.roots?.confirmed.total?x.unique.join(','):'?'].join('|')+'|');
    write('stage-yield.md',lines.join('\n'));
  }
  if(include('evidence')) {
    write('evidence-audit.json',rows.filter(r=>r.findings).map(r=>({...identity(r),findings:r.findings})));
    const items=[],lookup={},cases=new Map();
    const shuffled=queue.map(q=>({...q,order:crypto.randomUUID()})).sort((a,b)=>b.priority-a.priority||a.order.localeCompare(b.order));
    for(const {r,f,control} of require('./misses').order(shuffled)) {
      if(!cases.has(key(r))) cases.set(key(r),crypto.randomUUID());
      const id='B'+(items.length+1);
      items.push({blind_id:id,case:cases.get(key(r)),...f.blind});
      lookup[id]={...identity(r),finding:f.id,fingerprint:f.fingerprint,visible:f.visible,control,artifact_digest:r.artifact_digest,labels_hash:r.labels_hash};
    }
    require('./misses').sample(items,lookup,write,blind);
    write('blind.json',items,blind);
    write('key.json',lookup,blind);
    write('labels.json',Object.fromEntries(items.map(x=>[x.blind_id,''])),blind);
    write('adjudication-summary.md',['# Hàng đợi phân xử','',items.length+' finding chưa phân xử, gồm cả finding đã rút hoặc bị ẩn. Chỉ chia sẻ blind.json với người đánh giá được phép. Giữ riêng key.json. Không nhập nhãn vào corpus gốc.','',
      ...Object.entries(summary.corpora).map(([k,v])=>'- '+k+' có '+v.visible+' finding hiển thị, '+v.precision.tp+' TP, '+v.precision.fp+' FP và '+v.precision.unknown+' chưa phân xử. Precision toàn bộ '+(v.precision.unknown?'N/A':v.precision.value??'N/A')+'.')].join('\n'));
  }
  if(include('simulate')) write('simulations.json',{decisions:gates,cases:sims});
  if(!['all','quality','report'].includes(cmd)) return;
  write('comparison.json',{baseline,pairs,spread});
  write('comparison.md',['# Đối chiếu Appsmith lịch sử','',baseline.status+' · Bốn case cùng SHA, một lượt mỗi cấu hình. Các mode này có trước thử nghiệm context.','',
    '|Mode|Khớp nhãn|Finding khớp|Calls|Input|Chưa cache|Output|Phút|','|---|---|---|---|---|---|---|---|',
    ...baseline.results.map(r=>'|'+[r.config,r.hits+'/'+r.expected,r.matched_findings,r.calls,r.input,r.uncached,r.output,(r.wall_ms/60000).toFixed(2)].join('|')+'|'),
    '',...baseline.issues||[], '',pairs.length+' cặp lịch sử tương thích. Mỗi cặp giữ riêng cấu hình và workload trong comparison.json.'].join('\n'));
  write('regressions.md',['# Rủi ro khi bỏ P0','','Các nhãn chỉ được P0 tìm thấy trong đầu ra đã lưu. Replay không dự đoán phản ứng của model khi thay đổi lịch chạy.','',
    ...sims.filter(x=>x.S1.unsafe).map(x=>'- '+x.run+' / '+x.case_id+' #'+x.repeat+' · '+(x.S1.lost_labels.join(', ')||'thiếu phạm vi V0')),
    '','## Lượt bị loại','',...rows.filter(r=>r.status!=='ELIGIBLE').map(r=>'- '+r.run+' / '+r.case_id+' #'+r.repeat+' · '+r.status+' · '+[...r.issues,...r.gaps||[]].join(', '))].join('\n'));
  const fmtPct=x=>x==null?'N/A':(x*100).toFixed(1)+'%';
  const auditTable=['## Kiểm toán nhãn & tránh né (Recall Audit & Avoidance)','',
    '|Corpus|legacy_label_hits|sensitive_hits|adjudicated_root_hits|empty_graph_rate|counter_evidence_rate|cannot_determine_rate|fresh_rewrite_calls|transport_recovery_calls|',
    '|---|---|---|---|---|---|---|---|---|',
    ...Object.entries(summary.corpora).map(([k,v])=>{
      const ra=v.recall_audit||{};
      const av=v.avoidance||{};
      return '|'+[k,ra.legacy_label_hits??0,ra.sensitive_hits??0,ra.adjudicated_root_hits??0,
        fmtPct(av.accepted?.empty_graph_rate),fmtPct(av.accepted?.counter_evidence_rate),
        fmtPct(av.verdicts_overall?.cannot_determine_rate),
        av.retries?.fresh_rewrite_calls??0,av.retries?.transport_recovery_calls??0].join('|')+'|';
    })];
  const lines=['# Đánh giá ARW offline','', 'Manifest '+manifest.id,'',
    '|Corpus|Case|Nhãn|Nhãn có root|Lượt hợp lệ|Finding hiển thị|Chưa phân xử|',
    '|---|---|---|---|---|---|---|',...Object.entries(summary.corpora).map(([k,v])=>'|'+[k,v.cases,v.expected,v.mapped,v.status.ELIGIBLE||0,v.visible,v.precision.unknown].join('|')+'|'),
    '','[Đối chiếu lịch sử](comparison.md) · [Chi phí từng bước](stage-yield.md) · [Rủi ro](regressions.md) · [Phân xử](adjudication-summary.md)',
    '',...auditTable,'',...highlights(summary.stats,mappings,baseline),'','## Quyết định','',...gates.map(x=>'- **'+x.id+' '+x.status+'** — '+x.reason),
    '','## Giới hạn','',
    'Tách tập phát triển đã dùng để đặt giả thuyết và tập đối chiếu hồi cứu. Tất cả repeat của cùng case nằm cùng tập. Không có tập kiểm chứng độc lập. Không tính xác suất đúng từ nhãn khớp dòng hoặc keyword. Chưa đo latency, precision hoặc chi phí của thay đổi trên Luna.',
    '','Số lượt theo trạng thái, mẫu thiếu và khoảng precision nằm trong summary.json. Nhóm nghi trùng chỉ phục vụ phân tích độ nhạy. Không cộng dồn Java study với corpus chính.'];
  write('summary.json',summary);
  write('final-report.md',lines.join('\n'));
}
module.exports={partition,build,writeReports,baseline,compare,suggest};
