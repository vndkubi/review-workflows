'use strict';
const {sha256}=require('./util');
const symbols=f=>[f.symbol,f.method,f.target,f.operation,f.field];

// One process, one immutable digest. Every request still authenticates the bytes.
// Retain just the requested indexes. Large snapshots stay on the scan path.
function reader(digest,mode,maxBytes=8*1024*1024) {
  let rows;
  const indexes=new Map();
  return function lookup(raw,args) {
    if (sha256(raw)!==digest) throw Error('Semantic digest mismatch');
    const key=args.id?'id':args.file?'file':'symbol';
    const value=args[key];
    if (mode!=='lazy'||Buffer.byteLength(raw)>maxBytes)
      return JSON.parse(raw).filter(f=>key==='symbol'?symbols(f).includes(value):f[key]===value);
    rows??=JSON.parse(raw);
    if (!indexes.has(key)) {
      const index=new Map();
      for(const f of rows) {
        for(const v of key==='symbol'?new Set(symbols(f)):[f[key]]) {
          if (typeof v!=='string') continue;
          if (!index.has(v)) index.set(v,[]);
          index.get(v).push(f);
        }
      }
      indexes.set(key,index);
    }
    return indexes.get(key).get(value)||[];
  };
}
module.exports={reader};
