'use strict';
const COMPACT_HEADER='Rows start with shape index, followed by fields in shapes[index] order. {"$":n} means dictionary[n]. Unwrap literal values. Optional order lists row indices including repeats.\n';
const ALIAS_HEADER='Generated J<n> values in id/fact_id are local references only. Do not use as tool or evidence IDs.\n';
const RAW_HEX24_RE=/^[a-f0-9]{24}$/;
const LOCAL_ALIAS_RE=/^J\d+$/;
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
  const s=COMPACT_HEADER+JSON.stringify(table);
  return Buffer.byteLength(s,'utf8')<Buffer.byteLength(original,'utf8') ? s : original;
}

function collectReserved(value, reserved) {
  if (Array.isArray(value)) {
    for (const item of value) collectReserved(item, reserved);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    const v = value[key];
    if ((key === 'id' || key === 'fact_id') && typeof v === 'string' && LOCAL_ALIAS_RE.test(v)) {
      reserved.add(v);
    } else if (v && typeof v === 'object') {
      collectReserved(v, reserved);
    }
  }
}

function applyAliases(value, aliases, reverseAliases, reserved, state) {
  if (Array.isArray(value)) return value.map((item) => applyAliases(item, aliases, reverseAliases, reserved, state));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).map((key) => {
    const v = value[key];
    if ((key === 'id' || key === 'fact_id') && typeof v === 'string' && RAW_HEX24_RE.test(v)) {
      let local = aliases.get(v);
      if (!local) {
        do {
          local = 'J' + state.next++;
        } while (reserved.has(local));
        aliases.set(v, local);
        reverseAliases.set(local, v);
      }
      return [key, local];
    }
    return [key, applyAliases(v, aliases, reverseAliases, reserved, state)];
  }));
}

function restoreAliases(value, reverseAliases) {
  if (Array.isArray(value)) return value.map((item) => restoreAliases(item, reverseAliases));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).map((key) => {
    const v = value[key];
    if ((key === 'id' || key === 'fact_id') && typeof v === 'string' && reverseAliases?.has(v)) {
      return [key, reverseAliases.get(v)];
    }
    return [key, restoreAliases(v, reverseAliases)];
  }));
}

function semanticView(facts, { presentation = 'legacy' } = {}) {
  const original = JSON.stringify(facts);
  const original_bytes = Buffer.byteLength(original, 'utf8');
  const rawResult = (fallback = null) => ({
    text: original,
    payload: original,
    header: '',
    aliases: new Map(),
    reverseAliases: new Map(),
    stats: {
      format: 'raw',
      original_bytes,
      rendered_bytes: original_bytes,
      alias_count: 0,
      fallback,
    },
  });
  if (presentation !== 'compact_alias') return rawResult(null);
  if (!Array.isArray(facts) || !facts.length) return rawResult('not_smaller');
  const reserved = new Set();
  collectReserved(facts, reserved);
  const aliases = new Map();
  const reverseAliases = new Map();
  const aliased = applyAliases(facts, aliases, reverseAliases, reserved, { next: 0 });
  let payload;
  try {
    const table = encode(aliased);
    payload = JSON.stringify(table);
    const restored = restoreAliases(decode(JSON.parse(payload)), reverseAliases);
    if (JSON.stringify(restored) !== original) return rawResult('roundtrip_failed');
  } catch {
    return rawResult('roundtrip_failed');
  }
  const header = COMPACT_HEADER + (aliases.size > 0 ? ALIAS_HEADER : '');
  const text = header + payload;
  const rendered_bytes = Buffer.byteLength(text, 'utf8');
  if (rendered_bytes >= original_bytes) return rawResult('not_smaller');
  return {
    text,
    payload,
    header,
    aliases,
    reverseAliases,
    stats: {
      format: 'compact',
      original_bytes,
      rendered_bytes,
      alias_count: aliases.size,
      fallback: null,
    },
  };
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

// Keep edge order and multiplicity. A list index is local to the prompt
// and must never be used as a caller or evidence ID.
function expandJavaLinks({targetLists,links}) {
  return links.flatMap(({kind,from,toList,confidence}) =>
    targetLists[toList].map(to => ({kind,from,to,confidence})));
}

function javaLinks(edges) {
  const raw = edges.map(e => JSON.stringify(e)).join('\n');
  if (edges.length < 2) return raw;
  const links = [], targetLists = [], indices = new Map();
  let targets = [], previous;
  function finish() {
    if (!targets.length) return;
    const key = JSON.stringify(targets);
    if (!indices.has(key)) {
      indices.set(key,targetLists.length);
      targetLists.push(targets);
    }
    links.at(-1).toList = indices.get(key);
    targets = [];
  }
  for (const {kind,from,to,confidence} of edges) {
    const key = JSON.stringify([kind,from,confidence]);
    if (key !== previous) {
      finish();
      links.push({kind,from,toList:null,confidence});
      previous = key;
    }
    targets.push(to);
  }
  finish();
  const data = JSON.stringify({targetLists,links});
  const text = 'For each link check every target in targetLists[toList] in order with the stated kind and confidence. ' +
    'toList is a zero-based local index. Never cite it as evidence or a caller ID.\n' + data;
  if (Buffer.byteLength(text) >= Buffer.byteLength(raw)) return raw;
  const restored = expandJavaLinks(JSON.parse(data)).map(e => JSON.stringify(e)).join('\n');
  return restored === raw ? text : raw;
}

module.exports={encode,decode,compact,hybrid,semanticView,restoreAliases,javaLinks,expandJavaLinks};
