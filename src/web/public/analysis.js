'use strict';

// Keep this view's helpers private. app.js also defines reviewQuality.
const renderReviewAnalysis = (() => {

function analysisSource(row,location) {
  const rev=location.revision==='base'?'base':'head';
  const sha=row[rev], path=location.path, line=location.line || location.start_line;
  const info=path+' · '+rev+(line?' · L'+line:'');
  if(!path || location.repo || !/^[a-f0-9]{40}$/.test(sha) || !/^[\w.-]+\/[\w.-]+$/.test(row.repo)) return info;
  const href='https://github.com/'+row.repo+'/blob/'+sha+'/'+path.split('/').map(encodeURIComponent).join('/')+
    (line?'#L'+line+(location.end_line>line?'-L'+location.end_line:''):'');
  return h('a',{href,target:'_blank',rel:'noopener noreferrer',class:'mono'},info+' ↗');
}

function analysisQuotes(row,evidence) {
  return (evidence||[]).map(e=>h('details',{class:'rc-quote'},
    h('summary',{class:'mono'},(e.path||e.kind).split('/').pop(),' · L',e.start_line,
      e.end_line>e.start_line?'–'+e.end_line:''),
    h('pre',{},e.quote),e.kind==='code' ? analysisSource(row,e) : e.path));
}

// Populate long lists only on first expansion. Keep every message and duplicate.
function disclosure(title,content) {
  const box=h('details',{class:'ra-sites'},h('summary',{},title));
  box.addEventListener('toggle',()=>{ if(box.open && box.childElementCount===1) add(box,content()); });
  return box;
}

function validationMessages(group) {
  return disclosure('Original validation messages · '+group.items.length,
    ()=>h('ul',{},group.items.map(item=>h('li',{class:'mono'},item))));
}

function reviewOverview({row,groups,attention,quality:q,assessments},attempts) {
  const {pending,standalone,taskCount}=attention;
  const to=tab=>'#/analysis/'+row.id+'/'+tab;
  const count=(n,s)=>n+' '+s+(n===1?'':'s');
  const stat=(name,value)=>h('div',{class:'ra-fact'},h('span',{},name),h('strong',{},value));
  const action=text=>h('div',{class:'ra-action'},h('strong',{},'Next check'),h('div',{},text));
  const labelCounts=new Map();
  for(const e of assessments.entries) labelCounts.set(e.label,(labelCounts.get(e.label)||0)+1);
  const previous=attempts.filter(a=>a.repo===row.repo && a.pr===row.pr && a.id!==row.id &&
    a.head===row.head && a.started<row.started);
  function groupCard(i,taskError) {
    const g=groups[i];
    return h('article',{class:'ra-check'},
      h('div',{class:'row'},h('strong',{},g.title),
        !g.title.includes(g.category) && h('span',{class:'badge warn'},g.category)),
      g.note && g.note!==taskError && h('p',{},g.note),
      action(g.action),
      g.evidence.length ? disclosure('Source evidence · '+g.evidence.length,()=>analysisQuotes(row,g.evidence)) : null,
      validationMessages(g));
  }
  function taskCard(entry) {
    const task=row.tasks[entry.index];
    const linked=entry.groups.map(i=>groups[i]);
    const messages=linked.reduce((n,g)=>n+g.items.length,0);
    return h('details',{class:'ra-check',open:pending.length===1},
      h('summary',{},h('strong',{},task.unit_id+' / '+task.role),' ',statusBadge(task.status || 'Unknown'),
        h('span',{class:'muted small'},' · ',messages?count(messages,'message'):'No linked gap'),
        task.error && h('div',{class:'mono ra-error'},task.error)),
      task.diagnostic?.length ? disclosure('Task diagnostics · '+task.diagnostic.length,
        ()=>h('ol',{class:'mono'},task.diagnostic.map(d=>h('li',{},d)))) : null,
      !linked.some(g=>g.action===entry.action) && action(entry.action),
      entry.groups.map(i=>groupCard(i,task.error)));
  }
  const partial=row.status==='partial';
  const decision=row.decision==='NOT_RECORDED'?'None recorded':row.decision || 'Unknown';
  return h('section',{class:'ra-overview'},
    h('div',{},
      h('div',{class:'row ra-heading'},h('h2',{},'What needs attention'),
        h('span',{class:'spacer'}),h('a',{href:to('gaps')},'All gaps · '+row.gaps.length+' ↗')),
      h('p',{class:'muted small'},taskCount==null?'Task coverage unknown':
        pending.length ? pending.length+' of '+taskCount+' tasks did not pass' : 'All '+taskCount+' tasks passed',
        ' · ',count(groups.length,'gap group'),' · Suggested checks only'),
      pending.map(taskCard),
      standalone.map(i=>groupCard(i)),
      !groups.length && !pending.length && h('div',{class:'panel'},
        partial?'No task or gap explains this partial result. Check the stop reason and original report.':
          'No issues listed here. Inspect the findings and verify the live PR before deciding.')),
    h('aside',{'aria-label':'Session summary'},
      h('section',{class:'panel ra-decision'},
        h('h2',{},'Review decision'),
        h('p',{},partial?'Approval unavailable for a partial review.':'Verify the live PR before deciding.'),
        stat('Recorded decision',decision),
        stat('Validation',row.validation || 'Unknown'),
        row.reason && stat('Result reason',row.reason)),
      h('section',{class:'panel'},
        h('h2',{},'Local feedback'),
        h('p',{class:'small muted'},q.assessed,' of ',q.total,' findings assessed'),
        [...labelCounts].map(([label,n])=>stat(label,n)),
        stat('Unassessed',q.total-q.assessed),
        stat('Reported misses',q.missed),
        q.assessed>0 && h('p',{class:'small muted'},'Label source unverified. Independent precision unknown.'),
        h('a',{href:to('feedback')},'Review findings ↗')),
      h('section',{class:'panel'},
        h('h2',{},'Session details'),
        stat('Wall time',row.wall==null?'Unknown':fmtMs(row.wall)),
        stat('Calls',row.usage.calls ?? 'Unknown'),
        row.usage.missing>0 && stat('Missing usage',row.usage.missing),
        h('a',{href:to('quality')},'Quality & cost ↗'),
        previous.length ? disclosure('Earlier sessions on this head · '+previous.length,()=>[
          h('p',{class:'muted small'},'Compare base, patch and scope before drawing conclusions.'),
          previous.map(a=>h('p',{},h('a',{href:'#/compare/'+row.id+'/'+a.id},
            'Compare with '+a.study+' · '+fmtTime(a.started)+' ↗')))]) : null)));
}

function reviewGaps({row,groups}) {
  const cards=h('div',{}),filter=h('select',{'aria-label':'Gap type'},
    h('option',{value:''},'All gap types'),[...new Set(groups.map(g=>g.category))].map(k=>h('option',{value:k},k)));
  function draw() {
    const visible=groups.filter(g=>!filter.value || filter.value===g.category);
    put(cards,visible.map(g=>{
      const sites=g.unit ? (row.sites||[]).filter(s=>s.unit_id===g.unit) : [];
      const body=h('details',{class:'panel ra-gap',open:visible.length<=2},
        h('summary',{},h('strong',{},g.title),' ',g.unit && g.title.includes('/')?h('span',{class:'badge warn'},g.category):null,
          h('span',{class:'muted small'},' · ',g.items.length,g.items.length===1?' gap':' gaps')),
        g.note && h('p',{},g.note),
        g.diagnostic?.length ? h('p',{class:'small mono'},g.diagnostic.join(' → ')) : null,
        h('div',{class:'ra-action'},h('strong',{},'Next check'),h('div',{},g.action)),
        analysisQuotes(row,g.evidence),
        sites.length ? disclosure('Assigned callers · '+sites.length,
          ()=>h('ul',{},sites.map(s=>h('li',{},h('strong',{},s.caller+' · '+s.verdict+' '),
            s.from?.path && analysisSource(row,s.from),' → ',s.to?.symbol||s.to?.path)))) : null,
        validationMessages(g));
      return body;
    }));
  }
  filter.onchange=draw;
  draw();
  return h('section',{},h('div',{class:'row'},h('h2',{},'Validation gaps · ',row.gaps.length),
    h('span',{class:'spacer'}),groups.length?filter:null),
    h('p',{class:'muted small'},'Grouped by task and likely cause. These checks are suggestions. The original verdicts stay unchanged.'),
    !row.unresolved && h('p',{class:'notice'},'Older archive. Export again to include check notes and caller locations.'),
    !groups.length && h('p',{},'No validation gaps recorded. Review the findings and verify the current PR before deciding.'),cards);
}

function reviewFeedback({row,assessments}) {
  const info=h('p',{class:'small muted','aria-live':'polite'});
  const missed=h('div',{});
  const panel=h('section',{});
  let saving=false;
  const update=()=>put(info,assessments.entries.length+' of '+row.findings.length+' findings assessed · '+
    assessments.missed.length+' reported misses · Local to this session. No approval or posting.');
  function track(form) {
    form.addEventListener('input',()=>{form.dataset.unsaved='true';});
    form.addEventListener('change',()=>{form.dataset.unsaved='true';});
    return form;
  }
  async function save(form,change,done) {
    if(saving) return;
    saving=true;
    const message=form.querySelector('[role="status"]');
    put(message,'Saving…');
    const fields=[...form.querySelectorAll('input,textarea,select,button')];
    fields.forEach(el=>{el.disabled=true;});
    try {
      assessments=await api('POST','/api/review-analysis/'+row.id+'/assessments',{
        ...change,head:row.head,digest:row.digest,attempt:row.id,version:assessments.version});
      delete form.dataset.unsaved;
      done();
      update();
      put(message,'Saved locally');
    } catch(err) {put(message,err.message);}
    finally {saving=false;fields.forEach(el=>{el.disabled=false;});}
  }
  function assessment(f) {
    const entry=()=>assessments.entries.find(e=>e.id===f.id);
    const badge=h('span',{class:'chip'});
    const label=h('select',{required:true,'aria-label':'Assessment for '+f.id},
      h('option',{value:''},'Choose assessment'),assessments.labels.map(l=>h('option',{value:l},l)));
    const note=h('textarea',{rows:2,maxlength:2000,placeholder:'What supports your assessment?', 'aria-label':'Note for '+f.id});
    const payload={id:f.id,hash:assessments.hashes[f.id]};
    const clear=h('button',{type:'button',class:'btn',onclick:()=>save(form,{...payload,action:'clear'},sync)},'Clear assessment');
    function sync() {
      const e=entry();
      put(badge,e ? e.label+' · '+fmtTime(e.at) : 'Unassessed');
      label.value=e?.label || '';
      note.value=e?.note || '';
      clear.hidden=!e;
    }
    const form=track(h('form',{class:'ra-form',onsubmit:e=>{
      e.preventDefault();
      save(form,{...payload,action:'assess',label:label.value,note:note.value},sync);
    }},label,note,h('div',{class:'row'},h('button',{class:'btn primary'},'Save assessment'),clear,
      h('span',{class:'small',role:'status'}))));
    sync();
    return h('details',{class:'panel ra-gap'},h('summary',{},
      h('span',{class:'badge '+f.severity},f.severity),' ',h('strong',{},f.title),' ',badge),
      h('p',{class:'small muted'},f.id+' · '+f.state+(f.canonical===false?' · Additional cluster member':'')),
      h('p',{},f.asis),f.impact && h('p',{},f.impact),
      h('details',{},h('summary',{},'Original evidence · '+f.evidence.length),analysisQuotes(row,f.evidence)),form);
  }
  function showMissed() {
    put(missed,assessments.missed.map(e=>{
      const box=h('div',{class:'ra-action'},h('strong',{},e.title),h('p',{},e.note),
        h('div',{class:'row'},fmtTime(e.at),h('button',{class:'btn',type:'button',onclick:()=>{
          if(confirm('Remove this local missed finding?')) save(box,{action:'remove-missed',id:e.id,hash:e.hash},showMissed);
        }},'Remove'),h('span',{role:'status'})));
      return box;
    }));
  }
  const title=h('input',{required:true,maxlength:240,placeholder:'Missed finding title','aria-label':'Missed finding title'});
  const evidence=h('textarea',{required:true,rows:3,maxlength:2000,placeholder:'File, lines, trigger and impact','aria-label':'Missed finding evidence'});
  const form=track(h('form',{class:'ra-form',onsubmit:e=>{
    e.preventDefault();
    save(form,{action:'missed',title:title.value,note:evidence.value},()=>{form.reset();showMissed();});
  }},title,evidence,h('div',{class:'row'},h('button',{class:'btn primary'},'Save missed finding'),h('span',{role:'status'}))));
  update();showMissed();
  return put(panel,h('h2',{},'Reviewer feedback'),info,
    h('details',{class:'panel'},h('summary',{},'Report a missed finding'),form),missed,
    row.findings.map(assessment));
}

function reviewQuality({row,quality:q}) {
  const u=row.usage, unknown='Insufficient data';
  const num=n=>n==null?unknown:fmtNum(n);
  const ms=n=>n==null?unknown:fmtMs(n);
  const tokens=t=>t.tokens==null?(t.known?'≥'+num(t.known):unknown):num(t.tokens);
  const percent=n=>(100*n).toFixed(1)+'%';
  const card=(label,value,hint)=>h('div',{class:'rc-metric'},h('div',{class:'small muted'},label),
    h('strong',{},value),h('div',{class:'small muted'},hint));
  const fact=(name,value)=>h('div',{class:'ra-fact'},h('span',{},name),h('strong',{},value));
  const critical=u.critical;
  const taskList=h('div',{class:'ra-tasks'});
  const tasks=u.byTask||[];
  const max=Math.max(1,...tasks.map(t=>t.known));
  const filter=h('input',{type:'search','aria-label':'Filter tasks',placeholder:'Filter tasks',oninput:draw});
  function draw() {
    const selected=tasks.filter(t=>t.label.toLowerCase().includes(filter.value.trim().toLowerCase()));
    put(taskList,selected.length ? selected.map(t=>h('details',{class:'ra-task'},
      h('summary',{},h('span',{class:'mono'},t.label),h('meter',{min:0,max,value:t.known,
        'aria-label':t.label+' known tokens'}),h('strong',{},tokens(t)),
        h('span',{class:'small muted'},ms(t.worker))),
      h('div',{class:'ra-breakdown'},fact('Calls',t.calls),fact('Missing usage',t.missing),
        fact('Fresh input',num(t.fresh)),fact('Cached input',num(t.cached)),fact('Output',num(t.output)),
        fact('Reasoning in output',num(t.reasoning)),fact('Repair calls',num(t.repairs)),fact('Repair tokens',num(t.repairTokens))))) :
      h('p',{class:'muted'},tasks.length?'No matching tasks.':'Export a fresh archive for per-task usage.'));
  }
  draw();
  const repairShare=u.tokens>0 && u.repairTokens!=null ? percent(u.repairTokens/u.tokens)+' of total' : 'Share unavailable';
  return h('section',{},
    h('div',{class:'row'},h('h2',{},'Review quality'),h('span',{class:'spacer'}),
      h('a',{href:'#/analysis/'+row.id+'/feedback'},'Review labels ↗')),
    h('div',{class:'ra-cards'},
      card('Confirmed',num(q.confirmed),q.assessed+' of '+q.total+' assessed'),
      card('False positives',num(q.falsePositives),'Local labels'),
      card('Missed findings',num(q.missed),'Reported locally'),
      card('Local precision',q.precision==null?unknown:percent(q.precision),q.confirmed+' of '+q.graded+' binary labels confirmed')),
    h('p',{class:'small muted'},'Label source unverified. Independent precision unknown. Local precision uses confirmed and false-positive labels only. Unassessed findings and reported misses do not establish recall.'),
    h('details',{class:'ra-sites'},h('summary',{},'Coverage · '+row.files.join('/')+' files · '+
      row.callers.join('/')+' callers · '+row.checks.join('/')+' check responses · '+row.gaps.length+' gaps'),
      h('p',{},'Responses include unresolved checks. ',h('a',{href:'#/analysis/'+row.id+'/gaps'},'Inspect gaps ↗'))),
    h('h2',{class:'mt12'},'Cost & time'),
    u.missing>0 && h('p',{class:'rc-warnings'},u.missing+' of '+u.calls+' calls have incomplete usage. ≥ marks lower bounds. Breakdowns include measured calls only.'),
    h('div',{class:'ra-cards'},
      card('Total tokens',tokens(u),u.calls+' calls'),
      card('Repair tokens',num(u.repairTokens),repairShare),
      card('Wall time',ms(row.wall),row.workers+' workers configured'),
      card('Time to decision',ms(q.timeToDecision),row.decision==='NOT_RECORDED'?'No recorded decision':row.decision)),
    h('div',{class:'ra-breakdown panel'},
      fact('Fresh input',num(u.fresh)),fact('Cached input',num(u.cached)),fact('Total output',num(u.output)),
      fact('Reasoning in output',num(u.reasoning)),fact('Worker time summed',ms(u.worker)),
      fact('Repairs / transport retries',num(u.repairs)+' / '+num(u.transport))),
    h('div',{class:'ra-action'},h('strong',{},'Critical path before synthesis'),
      critical ? h('div',{},h('span',{class:'mono'},critical.last),' finished last. Its final call ran ',
        ms(critical.lastMs),', including ',h('strong',{},ms(critical.solo)),' without other tasks running. ',
        'Synthesis started ',ms(critical.barrier),' later and took ',ms(critical.synthesis),'.') : unknown,
      h('div',{class:'small muted'},'Observed final wait only. Parallel worker times overlap. Earlier dependencies and potential savings are unknown.')),
    h('div',{class:'row mt12'},h('h2',{},'Usage by task'),h('span',{class:'spacer'}),filter),
    h('p',{class:'small muted'},'Reported tokens and summed worker time. Expand a task for details.'),
    taskList);
}

return async function renderReviewAnalysis(arg,signal) {
  const [id,view='overview']=arg.split('/');
  const {attempts}=await api('GET','/api/review-comparisons',undefined,signal);
  if (!attempts.length) return put($main,h('h1',{},'Review analysis'),h('p',{},'No completed or partial reviews available.'));
  const chosen=id || attempts[0].id;
  if (!attempts.some(a=>a.id===chosen)) return put($main,h('p',{class:'notice'},'Review unavailable. ',h('a',{href:'#/analysis'},'Choose another review')));
  const data=await api('GET','/api/review-analysis/'+chosen,undefined,signal);
  const {row}=data;
  const pick=h('select',{'aria-label':'Review session',onchange:()=>{location.hash='#/analysis/'+pick.value+'/'+view;}},
    attempts.map(a=>h('option',{selected:a.id===chosen,value:a.id},
      a.repo+' #'+a.pr+' · '+a.study+' · '+a.head.slice(0,8)+' · '+fmtTime(a.started))));
  const tabs=[['overview','Overview',reviewOverview],['gaps','Gaps',reviewGaps],
    ['feedback','Feedback',reviewFeedback],['quality','Quality & cost',reviewQuality]];
  const current=tabs.find(t=>t[0]===view) || tabs[0];
  put($main,h('div',{class:'rc ra'},
    h('div',{class:'row'},h('h1',{},'Review analysis'),h('span',{class:'spacer'}),pick),
    h('div',{class:'panel ra-head'},h('div',{class:'row'},h('strong',{},row.repo+' #'+row.pr+' · '+row.study),
      statusBadge(row.status),h('span',{class:'mono'},row.head.slice(0,12)),h('span',{class:'spacer'}),
      h('a',{href:'#/compare/'+chosen},'Compare reviews ↗')),
      h('p',{class:'small'},row.files.join('/')+' files reviewed · '+row.callers.join('/')+' caller responses · '+
        row.checks.join('/')+' check responses'),
      h('p',{class:'small muted'},'Saved snapshot · Target '+(row.target||'unknown').slice(0,8)+
        ' · Live freshness unknown. Verify head, target and merge base before deciding.')),
    h('nav',{class:'ra-tabs','aria-label':'Review analysis'},tabs.map(([name,label])=>
      h('a',{href:'#/analysis/'+chosen+'/'+name,'aria-current':name===current[0]?'page':null},label))),
    current[2](data,attempts)));
};
})();
