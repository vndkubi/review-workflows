'use strict';
// Read-only projection. Neither a checkpoint nor a matching ID can create a
// finding. Only collectState's accepted packet and computeOutcome can do so.
const path=require('node:path');
const {sha256Value,readJsonIfExists}=require('./util');
const records=require('./reviewer-records');
const work=require('./reviewer-work');

function collect({dir,sources,units,packets,findings,aliases=[]}) {
  const rows=[],context=sources.context;
  const targets=new Map(aliases.map(a=>[a.id,a.duplicate_of]));
  const metas=new Map(findings.map(m=>[m.id,m]));
  const accepted=new Map();
  for(const {unit_id,role,packet} of packets) {
    if(packet.context_digest!==context.context_digest) continue;
    for(const f of packet.findings) accepted.set(sha256Value([unit_id,role,f]),{unit_id,role,f});
  }
  function disposition(unit,role,f,row) {
    const key=sha256Value([unit,role,f]),meta=metas.get(f.id);
    let status='PENDING';
    if(accepted.has(key)&&meta?.unit_id===unit&&meta.role===role) {
      accepted.delete(key);
      row.events.push('PACKET');
      row.finding=f.id;
      row.state=meta.state;
      row.severity=meta.severity;
      const target=targets.get(f.id);
      if(meta.state==='withdrawn') status='WITHDRAWN';
      else if(target&&target!==f.id&&metas.has(target)) {
        status='MERGED';
        row.target=target;
      } else if(meta.bucket==='needs_verification'||['unverified','unresolved','disputed'].includes(meta.state)) status='PENDING';
      else if(Number(meta.severity.slice(1))>Number(f.severity.slice(1))) status='DOWNGRADED';
      else status='RETAINED';
    }
    rows.push({...row,unit,role,status,events:[...row.events,status]});
  }
  for(const unit of units.filter(work.recordUnit)) for(const owner of work.plan(unit)) {
    const task=owner.id;
    try {
      const doc=readJsonIfExists(path.join(dir,'b7',task+'.json'));
      if(!doc) {
        rows.push({task,status:'MISSING',events:['NO_LEDGER']});
        continue;
      }
      const {hash,...body}=doc;
      const scope=sha256Value([context.context_digest,owner,records.tableFor(owner,unit,sources).hash]);
      if(doc.scope!==scope||doc.head!==context.source.head_sha||hash!==sha256Value(body)) throw Error('Invalid checkpoint');
      for(const [claim,issue] of doc.rejected) {
        rows.push({task,claim,status:'PENDING',reason:records.rejectionReason(issue),events:['REJECTED','PENDING']});
      }
      for(const {kind,value} of doc.records) if(kind==='finding') {
        const fixed=doc.repairs?.filter(r=>r.id===value.id)||[];
        for(const repair of fixed.length?fixed:[null]){
          disposition(unit.id,'technical',value,{task,claim:repair?.claim||sha256Value([scope,value]),
            reason:repair?.reason,events:repair?['REJECTED','REPAIRED']:['RECORDED']});
        }
      }
    } catch {
      rows.push({task,status:'STALE',events:['UNVERIFIED_LEDGER']});
    }
  }
  for(const [claim,{unit_id,role,f}] of accepted) disposition(unit_id,role,f,{claim,events:[]});
  return rows;
}
module.exports={collect};
