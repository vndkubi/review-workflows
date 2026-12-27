'use strict';
// One immutable Git tree. Primary ranges are the only citation authority.
// Never search by basename, near a supplied line, in another range, or
// through the read-only windows that may appear beside a range.
const {sha256,sha256Value} = require('./util');
const {validateAgainst,outputSchema,prunedSchema} = require('./schema');

function evidenceMode(value = 'literal') {
  if (!['literal','quote','id'].includes(value)) throw Error('Repository evidence must be literal, quote or id');
  return value;
}

function definition(job, ids = false) {
  return (job.claims ? 'assessment' : 'review') + (ids ? 'ById' : '');
}

// Every unit in a snapshot shares a commit SHA. Bind only the request
// schema to the assigned unit, without mutating the cached definitions.
function requestSchema(job, native) {
  const def = definition(job, job.lineIds);
  const schema = native ? outputSchema('repository',def) : prunedSchema('repository',def);
  const root = schema.$defs[def];
  const properties = { ...root.properties, unit:{ ...root.properties.unit, enum:[job.unit] } };
  schema.$defs[def] = { ...root, properties };
  if (native) schema.properties = properties;
  return schema;
}

function visit(packet, fn) {
  for (const [i,row] of (packet.rows || []).entries()) fn(row,'rows['+i+']',true);
  const group = packet.assessments ? 'assessments' : 'findings';
  for (const [i,item] of packet[group].entries()) {
    for (const [j,ref] of item.evidence.entries()) fn(ref,group+'['+i+'].evidence['+j+']',false);
  }
}

// Called on a fresh candidate only. The raw answer stays unchanged on disk.
function relocateQuotes(packet,job) {
  if (validateAgainst('repository',packet,definition(job)).length || packet.unit!==job.unit) return [];
  const ranges=new Map(job.ranges.map(r=>[r.id,r])), changes=[];
  visit(packet,(ref,at)=>{
    const r=ranges.get(ref.id);
    if (!r || ref.line<r.start || ref.line>r.end || !ref.quote.trim() ||
        r.lines[ref.line-r.start]===ref.quote) return;
    const pos=r.lines.indexOf(ref.quote);
    if (pos<0 || r.lines.lastIndexOf(ref.quote)!==pos) return;
    changes.push({at,id:r.id,from:ref.line,to:r.start+pos});
    ref.line=r.start+pos;
  });
  return changes;
}

// A hyphen can delimit a field name such as "-CVC" before the source
// string. Generate another handle instead of exempting input from masking.
function lineRef(key) {
  for (let i=0; i<32; i++) {
    const digest=sha256(i ? key+'\0'+i : key);
    const ref=Buffer.from(digest,'hex').subarray(0,9).toString('base64url');
    if (!ref.includes('-') && !/^\d+$/.test(ref)) return ref;
  }
  throw Error('Cannot allocate repository line ID');
}

// Opaque handles are scoped to the frozen job, including role, claims and
// primary source. Reissuing a repair of the same job keeps the handles stable.
function lineTable(job,runId,contextDigest) {
  const seed=sha256Value({version:1,runId,contextDigest,job});
  const byRef=new Map(), byId=new Map();
  const ranges=job.ranges.map(part=>{
    const omitted=new Set(part.omitted);
    const lines=part.lines.map((quote,i)=>{
      const line=part.start+i;
      if (omitted.has(line)) return ['', ''];
      const ref=lineRef(seed+'\0'+part.id+'\0'+line);
      if (byRef.has(ref)) throw Error('Duplicate repository line ID');
      byRef.set(ref,{id:part.id,line,quote});
      return [ref,quote];
    });
    const range={...part,lines};
    byId.set(part.id,range);
    return range;
  });
  const wire={...job,ranges,lineIds:true};
  if (job.claims) wire.claims=job.claims.map(f=>({...f,evidence:f.evidence.map(e=>{
    const r=byId.get(e.id);
    const pair=r?.lines[e.line-r.start];
    if (!pair || pair[1]!==e.quote) throw Error('Assessment evidence not in the supplied primary lines');
    return {id:e.id,ref:pair[0]};
  })}));
  return {wire,byRef};
}

// Decode on a copy. A rejected response must be sent back in its original
// wire format for repair, and can never bypass validation by mixing formats.
function decodeSelections(packet,job,table,issues) {
  const errors=validateAgainst('repository',packet,definition(job,true));
  if (errors.length) {
    for (const e of errors) issues.push({at:e.match(/^\$[\w.[\]]*/)?.[0]||'$',code:'SCHEMA'});
    return {errors};
  }
  const canonical=structuredClone(packet);
  visit(canonical,(item,at,row)=>{
    const loc=table.byRef.get(item.ref);
    if (row && item.verdict==='cannot_determine' && item.ref==='') {
      item.line=0;
      item.quote='';
    } else if (!loc || loc.id!==item.id) {
      errors.push(at+': choose the exact ref of a primary line in this range');
      issues.push({at,code:loc?'LINE_ID_RANGE':'LINE_ID_UNKNOWN'});
    } else {
      item.line=loc.line;
      item.quote=loc.quote;
    }
    delete item.ref;
  });
  return {canonical,errors};
}

module.exports={evidenceMode,definition,requestSchema,relocateQuotes,lineTable,decodeSelections};
