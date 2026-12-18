'use strict';
// The classifier suggests investigations. Only the validator owns verdicts.
const actions = {
  'Missing evidence':'Find the changed lines and caller or test that establishes the expected behavior. Keep the check open until then.',
  'Invalid packet':'Inspect the rejected fields against the frozen source. A corrected packet needs full validation.',
  'Task failure':'Check the last dispatch, timeout and retry history before deciding whether to retry this task.',
  'External dependency':'Check downstream consumers and the published API contract. Compare signatures or compile a representative external caller.',
  'Environment blocked':'Restore the missing dependency or tool and repeat the affected check in an approved environment.',
  'Stale snapshot':'Compare the PR head, target and merge base with the frozen revisions. Refresh the review before deciding.',
  'Human decision':'Ask the owner to clarify the intended contract and record the supporting requirement.'
};

function classify(text) {
  if (/stale snapshot|snapshot changed|PR changed:|drift detected|stale_context/i.test(text)) return 'Stale snapshot';
  if (/environment_blocked|missing tool|environment blocked|provider_unavailable/i.test(text)) return 'Environment blocked';
  if (/missing_source_link|unknown_evidence|validation error|invalid packet|^\$\.|schema error/i.test(text)) return 'Invalid packet';
  if (/timeout|timed out|deadline|no_progress|stall|inconclusive|missing job|task failed/i.test(text)) return 'Task failure';
  if (/external (?:callers?|clients?|consumers?|dependencies|MCP|API)|downstream (?:clients?|callers?)|outside (?:the )?(?:repo|checkout)/i.test(text)) return 'External dependency';
  if (/human decision|product decision|requires clarification|intent is unclear|owner confirmation/i.test(text)) return 'Human decision';
  return 'Missing evidence';
}

function explain(row) {
  const groups = new Map();
  // A check names a unit, whereas a job also names its role. Never guess
  // which task owns an ambiguous check in a multi-role unit.
  const tasks=row.tasks || [], owners=new Map();
  tasks.forEach((t,i)=>{
    for (const key of [t.unit_id,t.unit_id+'/'+t.role])
      owners.set(key,owners.has(key)?undefined:i);
  });
  for (const raw of row.gaps) {
    const check = /^Unresolved obligation: ([^/]+)\/([^/]+)\/(.+)$/.exec(raw);
    const job = /^(?:Missing job )?([\w.-]+)\/([\w.-]+)(?: is \S+)?$/.exec(raw);
    const unit = check?.[1] || job?.[1];
    const index=owners.get(job ? unit+'/'+job[2] : unit);
    const task=tasks[index];
    const key = check?.[2];
    const detail = row.unresolved?.find(c=>c.unit_id===unit && c.viewpoint===key);
    const cause = task && task.status!=='EXECUTED_PASS' ? task : null;
    const note = detail?.note || cause?.error || raw;
    const category = classify([note,cause?.status,raw].filter(Boolean).join(' '));
    const group = [unit,detail?.viewpoint,category,cause ? index : job?.[2]].join('/');
    if (!groups.has(group)) {
      const binder = category==='External dependency' && /binder|coercion|deserializ/i.test(note);
      const title = detail ? unit+' / '+key : [unit,category].filter(Boolean).join(' · ');
      groups.set(group,{title,unit,category,taskIndex:cause ? index : undefined,note:detail?.note || cause?.error,
        action:binder ? 'Inspect the binder contract. Test a legacy string value and the new typed value against the same dependency version.' : actions[category],
        evidence:detail?.evidence || [],items:[],diagnostic:cause?.diagnostic});
    }
    groups.get(group).items.push(raw);
  }
  return [...groups.values()];
}
// Indexes refer to this response only. Keep task diagnostics even when
// validation did not emit a corresponding gap (for example a vote).
function attention(row) {
  const groups=explain(row), pending=[], standalone=[], byTask=new Map();
  (row.tasks||[]).forEach((task,index)=>{
    if (task.status==='EXECUTED_PASS') return;
    const kind=classify([task.error,task.status].join(' '));
    const action=actions[kind==='Missing evidence'?'Task failure':kind];
    const entry={index,groups:[],action};
    pending.push(entry);
    byTask.set(index,entry);
  });
  groups.forEach((group,i)=>{
    const owner=byTask.get(group.taskIndex);
    (owner ? owner.groups : standalone).push(i);
  });
  return {groups,attention:{taskCount:row.tasks?.length || null,pending,standalone}};
}
module.exports = {explain,classify,attention};
