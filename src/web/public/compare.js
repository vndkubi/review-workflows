'use strict';
// Loaded before app.js. Shared DOM helpers resolve when the route opens.
async function renderReviewComparison(arg,signal) {
  const endpoint = '/api/review-comparisons';
  const page = h('div',{class:'rc'});
  put($main,page);
  const {attempts,unavailable} = await api('GET',endpoint,undefined,signal);
  const pr = r => r.repo+' #'+r.pr;
  const [target,prior] = arg.split('/');
  const picked = attempts.find(r=>r.id===target);
  const groups = [...new Set(attempts.map(pr))];
  const group = h('select',{'aria-label':'Pull request',onchange:()=>{
    location.hash='#/compare/'+attempts.find(r=>pr(r)===group.value).id;
  }},groups.map(key=>h('option',{value:key},key)));
  if (picked) group.value=pr(picked);
  add(page,h('div',{class:'row'},h('h1',{},'Compare reviews'),h('span',{class:'spacer'}),
    groups.length ? group : null,h('span',{class:'chip'},'Read only')));
  if (unavailable) add(page,h('p',{class:'notice'},unavailable+' unreadable attempts excluded.'));
  if (!attempts.length) return add(page,h('section',{class:'panel'},
    h('strong',{},'No review pairs yet'),
    h('p',{},'Use two completed or partial Reviewer sessions for one PR. Archived attempts can also be loaded from review-comparisons.json in the runs directory.')));
  if (target && !picked) return add(page,h('p',{class:'notice'},'Review unavailable. ',h('a',{href:'#/compare'},'Choose another review')));
  const right = picked || attempts[0];
  const list = attempts.filter(r=>pr(r)===pr(right));
  const left = prior ? list.find(r=>r.id===prior) : list.find(r=>r.id!==right.id && r.head===right.head) || list.find(r=>r.id!==right.id);
  if (!left || left.id===right.id) return add(page,h('p',{class:'notice'},prior ?
    'Invalid comparison. Select two different reviews for the same PR.' : 'This PR needs a second review with a report.'),
    prior && h('a',{href:'#/compare/'+right.id},'Reset selection'));
  const go = (a,b) => { location.hash='#/compare/'+b+'/'+a; };
  function picker(side,current,other) {
    const el = h('select',{'aria-label':side+' review',title:current.id,onchange:()=>side==='Before'?go(el.value,right.id):go(left.id,el.value)},
      list.map(r=>h('option',{value:r.id,disabled:r.id===other.id,selected:r.id===current.id},
        r.study+' · '+r.head.slice(0,8)+' · '+fmtTime(r.started))));
    return h('div',{class:'rc-pick'},h('div',{class:'row'},side,statusBadge(current.status),
      h('a',{class:'small',href:'#/analysis/'+current.id},'Review analysis ↗')),el);
  }
  add(page,h('section',{class:'rc-pickers panel'},picker('Before',left,right),
    h('button',{class:'btn','aria-label':'Swap reviews',title:'Swap reviews',onclick:()=>go(right.id,left.id)},'⇄'),
    picker('After',right,left)));
  const x = await api('GET',endpoint+'?'+new URLSearchParams({before:left.id,after:right.id}),undefined,signal);
  const {before:a,after:b} = x;
  const delta = (u,v) => v===u?'No change':(v>u?'+':'')+fmtNum(v-u);
  function metric(name,format,change) {
    return h('div',{class:'rc-metric'},h('div',{class:'muted small'},name),
      h('div',{},h('span',{class:'muted'},format(a)),' → ',h('strong',{},format(b))),
      h('small',{},change));
  }
  const duration = t=>t.wall==null?'Unknown':fmtMs(t.wall);
  const tokens = t=>t.usage.tokens==null ? (t.usage.known?'≥'+fmtNum(t.usage.known):'Unknown') : fmtNum(t.usage.tokens);
  add(page,h('div',{class:'rc-metrics'},
    ['files','callers','checks'].map((k,i)=>metric(['Files reviewed','Caller responses','Check responses'][i],
      t=>t[k].join('/'),a[k][1]===b[k][1]?delta(a[k][0],b[k][0]):'Scope changed')),
    metric('Wall time',duration,a.wall>0 && b.wall!=null ? ((b.wall-a.wall)/a.wall*100).toFixed(1)+'% elapsed' : 'Unavailable'),
    metric('Total tokens',tokens,x.incompleteUsage?'Incomplete usage':delta(a.usage.tokens,b.usage.tokens))));
  const warnings = [];
  if (!x.aligned) warnings.push('Source snapshots differ. Finding matching is disabled.');
  else if (x.changes.length) warnings.push('Same patch. Changed '+x.changes.map(k=>({target:'target branch tip',tool:'review runtime',conditions:'execution settings'}[k]||k)).join(' and ')+'.');
  const missing = a.usage.missing+b.usage.missing;
  if (x.incompleteUsage) warnings.push('Missing usage for '+missing+(missing===1?' call.':' calls.')+' ≥ marks a lower bound.');
  if ([a,b].some(t=>t.status==='partial')) warnings.push('Partial reviews cannot establish a quality or cost improvement.');
  function conditions(t) {
    return h('div',{},h('strong',{},t.study+' · '+t.validation),
      h('p',{class:'mono'},'Head '+t.head.slice(0,12)+' · Base '+t.base.slice(0,12)+' · Target '+(t.target||'unknown').slice(0,12)),
      h('p',{class:'small'},t.workers+' workers · '+t.usage.calls+' calls · '+t.usage.missing+' missing usage · ',
        t.usage.repairs==null?'Repairs unknown':t.usage.repairs+' repairs · '+fmtNum(t.usage.repairTokens)+' repair tokens'),
      h('p',{class:'mono'},'Attempt '+t.id+' · Patch '+t.patch+' · Tool '+t.tool),
      h('details',{},h('summary',{},'Validation gaps ('+t.gaps.length+')'),
        h('ul',{},t.gaps.map(g=>h('li',{},g)))));
  }
  add(page,h('details',{class:'rc-warnings'},
    h('summary',{},warnings.join(' ') || 'Review conditions and gaps'),h('div',{class:'rc-cols'},conditions(a),conditions(b))));
  const order=['Missing','Coverage gap','Changed','Uncertain','New','Repeated'];
  const summaries={
    Missing:'Reported only before. Check for a possible miss.',
    New:'Reported only after. This may be an existing issue.',
    Changed:'Suggested match with a different severity, state or category.',
    Repeated:'Suggested match based on shared code and claim terms.',
    Uncertain:x.aligned?'Insufficient evidence for a unique match.':'Different source snapshots. No pairing attempted.',
    'Coverage gap':'The corresponding task did not finish in the other review.'
  };
  const filters=h('div',{class:'rc-filters',role:'group','aria-label':'Finding status'});
  const body=h('div',{class:'rc-list'});
  const count=h('span',{class:'muted small','aria-live':'polite'});
  const canonical = t=>t.findings.filter(f=>f.canonical!==false);
  add(page,h('div',{class:'row rc-title'},h('h2',{},'Findings'),count,h('span',{class:'spacer'}),
    h('span',{class:'muted small'},canonical(a).length+' before → '+canonical(b).length+' after · '+x.examined+' pairs checked')),
    h('p',{class:'muted small'},'Suggested matches need human review. Open a finding to inspect both reports and their original quotes.'),filters,body);
  // Open only the exact quoted revision. Related repositories and frozen
  // policy inputs have no corresponding location in this checkout.
  function source(t,e) {
    const sha=e.revision==='base'?t.base:t.head;
    if(e.kind!=='code'||e.repo||!/^[a-f0-9]{40}$/.test(sha)||!/^[\w.-]+\/[\w.-]+$/.test(t.repo)) return null;
    const path=e.path.split('/').map(encodeURIComponent).join('/');
    const href='https://github.com/'+t.repo+'/blob/'+sha+'/'+path+'#L'+e.start_line+'-L'+e.end_line;
    return h('a',{href,target:'_blank',rel:'noopener noreferrer'},'View source at '+sha.slice(0,8)+' ↗');
  }
  function evidence(t,f,side) {
    if (!f) return h('div',{class:'rc-empty'},'No paired finding in '+t.study);
    const aliases = t.findings.filter(n=>n.canonical===false && n.cluster_id && n.cluster_id===f.cluster_id);
    return h('div',{class:'rc-evidence'},h('div',{class:'row small'},h('strong',{},side+' · '+t.study),
      h('span',{class:'mono'},f.id),h('span',{class:'chip'},f.state)),
      h('h3',{},f.severity,' · ',f.title),h('p',{},f.asis),f.trigger?.given && h('p',{},h('strong',{},'Trigger '),f.trigger.given),
      f.impact && h('p',{},h('strong',{},'Impact '),f.impact),
      f.evidence.map(e=>h('details',{class:'rc-quote'},h('summary',{class:'mono',title:e.path},
        (e.kind==='code'?e.repo|| (e.revision==='base'?'base':'head'):e.kind)+' · '+e.path.split('/').pop()+' · L'+e.start_line+
          (e.end_line===e.start_line?'':'–'+e.end_line)),
        h('p',{class:'small muted'},e.path),h('pre',{},e.quote),source(t,e))),
      aliases.length ? h('details',{},h('summary',{},'Other reports in this cluster ('+aliases.length+')'),
        aliases.map(n=>evidence({...t,findings:[]},n,side))) : null);
  }
  function entry(row) {
    const prev = a.findings.find(f=>f.id===row.before), next = b.findings.find(f=>f.id===row.after);
    const f=next||prev, status=row.status;
    const p = prev && next && x.pairs.find(t=>t.before===row.before && t.after===row.after);
    const other=x.pairs.filter(t=>t!==p && (t.before===row.before || t.after===row.after));
    const badge = sev=>h('span',{class:'badge '+sev},sev);
    const detail=h('details',{class:'rc-entry'});
    add(detail,h('summary',{},h('span',{class:'rc-label',dataset:{status}},status),
      h('span',{class:'rc-headline'},prev && next && prev.severity!==next.severity?[badge(prev.severity),' → ']:null,
        badge(f.severity),' ',f.title),
      h('span',{class:'rc-origin small muted'},row.gap || (prev&&next?prev.unit_id+' → '+next.unit_id:(prev?'Before':'After')+' · '+f.unit_id))));
    detail.addEventListener('toggle',()=>{
      if (!detail.open || detail.childElementCount>1) return;
      add(detail,h('div',{class:'rc-detail'},h('p',{},summaries[status]),
        p && h('p',{class:'small'},p.sites.length+' shared code locations',
          p.symbols.length?' · '+p.symbols.join(', '):'',row.changed.length?' · Changed '+row.changed.join(', '):''),
        h('div',{class:'rc-cols'},evidence(a,prev,'Before'),evidence(b,next,'After')),
        other.length ? h('details',{},h('summary',{},'Other possible overlaps ('+other.length+')'),
          other.map(t=>h('div',{},h('p',{},t.reason+' · '+t.sites.length+' shared locations'),
            h('div',{class:'rc-cols'},evidence(a,a.findings.find(n=>n.id===t.before),'Before'),
              evidence(b,b.findings.find(n=>n.id===t.after),'After'))))) : null));
    });
    return detail;
  }
  const entries=x.rows.slice().sort((l,r)=>order.indexOf(l.status)-order.indexOf(r.status)).map(r=>({status:r.status,node:entry(r)}));
  function show(label) {
    for (const btn of filters.children) btn.setAttribute('aria-pressed',String(btn.dataset.filter===label));
    const visible = entries.filter(r=>label==='All'||label===r.status);
    put(count,visible.length+' of '+entries.length+' rows');
    put(body,visible.length?visible.map(r=>r.node):h('p',{class:'muted'},'No findings in this group.'));
  }
  for (const label of ['All',...order]) {
    const n=label==='All'?entries.length:x.counts[label]||0;
    add(filters,h('button',{class:'btn',dataset:{filter:label},onclick:()=>show(label),title:summaries[label]},
      label,' ',h('strong',{},n)));
  }
  show('All');
}
