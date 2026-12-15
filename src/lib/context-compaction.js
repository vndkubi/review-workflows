'use strict';
// Preserve JSON key order, missing fields, duplicate rows and array order.
function encode(facts) {
  const shapes=[], groups=new Map(), dictionary=[], ids=new Map(), counts=new Map();
  const visit = value => {
    if (typeof value==='string' && value.length>=5) counts.set(value,(counts.get(value)||0)+1);
    if (Array.isArray(value)) value.forEach(visit);
  };
  for (const f of facts) Object.values(f).forEach(visit);
  for (const [v,n] of counts) if (n>1 && n*v.length > v.length+6*n) {
    ids.set(v,dictionary.length);
    dictionary.push(v);
  }
  function pack(x) {
    if (ids.has(x)) return {$:ids.get(x)};
    if (Array.isArray(x)) return x.map(pack);
    if (x && typeof x==='object') return {literal:x};
    return x;
  }
  const seen=new Map(), rows=[], order=[];
  for (const fact of facts) {
    const raw=JSON.stringify(fact);
    if (!seen.has(raw)) {
      const keys=Object.keys(fact), key=JSON.stringify(keys);
      if (!groups.has(key)) {
        groups.set(key,shapes.length);
        shapes.push(keys);
      }
      seen.set(raw,rows.length);
      rows.push([groups.get(key),...Object.values(fact).map(pack)]);
    }
    order.push(seen.get(raw));
  }
  return {shapes,dictionary,rows,...(rows.length===order.length ? {} : {order})};
}

function decode(table) {
  function unpack(x) {
    if (Array.isArray(x)) return x.map(unpack);
    if (x && typeof x==='object') return Object.hasOwn(x,'literal') ? x.literal : table.dictionary[x.$];
    return x;
  }
  const rows=table.rows.map(([shape,...values])=>Object.fromEntries(
    table.shapes[shape].map((key,i)=>[key,unpack(values[i])])));
  return table.order ? table.order.map(i=>rows[i]) : rows;
}

function compact(facts) {
  const table=encode(facts);
  const original=JSON.stringify(facts);
  if (JSON.stringify(decode(table))!==original) return original;
  const s='Rows start with shape index, followed by fields in shapes[index] order. {"$":n} means dictionary[n]. Unwrap literal values. Optional order lists row indices including repeats.\n'+JSON.stringify(table);
  return Buffer.byteLength(s)<Buffer.byteLength(original) ? s : original;
}

// The selected facts remain inline. Only optional supporting fields move to MCP.
function hybrid(facts) {
  const rows=facts.map(f=>{
    if (!f.id || f.required || f.kind==='BEHAVIOR_CHANGE') return f;
    const {laterSourceReads,via,...core}=f;
    if (!laterSourceReads && !via) return f;
    return {...core,supporting:Object.keys(f).filter(k=>k==='laterSourceReads'||k==='via')};
  });
  return 'Optional supporting fields are retrievable via arw_semantic_get by id. Follow next_cursor to the end. Missing data is unknown.\n'+compact(rows);
}

module.exports={encode,decode,compact,hybrid};
