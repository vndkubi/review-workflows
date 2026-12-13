'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { sha256Value, writeJsonAtomic, readJson, readJsonIfExists } = require('../util');
const { git } = require('../git');
const brain = require('../repo-brain');
const { indexFile } = require('../impact');
const { manifest, folder, store, validRef } = require('./store');

const CODE = /\.(java|py|tsx?|jsx?|mjs|cjs|go|kts?|swift|rs)$/i;
const DATA = /\.(json|ya?ml|sql|xml|proto|graphql|properties)$/i;
const sizeLimit = 400 * 1024;
const batchSize = 1024;
const maxBytes = 24 * 1024 * 1024;
const version = sha256Value([brain.indexerDigest(), ...[__filename,require.resolve('./graph'),require.resolve('./clients'),require.resolve('../schema-reader')].map(f=>fs.readFileSync(f,'utf8'))]);
const report = id => path.join(folder(id),'inventory.json');
function coverage(id) { return readJson(report(id)).coverage; }

function resolveSources(system, repos) {
  return system.sources.flatMap(source => [...new Set([source.tracking_ref,...source.supported_refs])].map(ref => {
    const dir = repos[source.repo]?.checkout;
    const sha = dir && git(dir,['rev-parse','--verify','--quiet',validRef(ref)+'^{commit}'],{allowFail:true})?.trim();
    const ok = /^[0-9a-f]{40,64}$/.test(sha || '');
    return { source:source.id, repo:source.repo, root:source.root, ref, sha:ok ? sha : null };
  }));
}

function inventory(dir, rev) {
  const all = [];
  for (const line of git(dir,['ls-tree','-rlz',rev.sha]).split('\0')) {
    if (!line) continue;
    const sep = line.indexOf('\t');
    const [mode,type,blob,bytes] = line.slice(0,sep).split(/\s+/);
    const file = line.slice(sep+1);
    if (rev.root !== '.' && !file.startsWith(rev.root+'/')) continue;
    let status = 'PENDING';
    if (type === 'commit') status = 'SUBMODULE';
    else if (mode === '120000') status = 'SYMLINK';
    else if (/(^|\/)(node_modules|vendor|third_party)\//.test(file)) status = 'EXCLUDED_VENDOR';
    else if (/\.(min\.js|map)$/.test(file)) status = 'EXCLUDED_GENERATED';
    else if (Number(bytes) > sizeLimit) status = 'TOO_LARGE';
    all.push({ path:file, blob, bytes:Number(bytes)||0, status });
  }
  return all;
}

// Read by immutable object ID. No checkout, textconv, or newline-delimited paths.
function objects(dir, batch) {
  const data = execFileSync('git',['cat-file','--batch'],{cwd:dir,windowsHide:true,
    input:batch.map(f=>f.blob+'\n').join(''),maxBuffer:maxBytes+batchSize*128});
  let pos=0;
  return batch.map(f=>{
    const end=data.indexOf(10,pos);
    if (end<0 || data.toString('ascii',pos,end)!==f.blob+' blob '+f.bytes) throw Error('Unexpected Git object');
    pos=end+1;
    const buf=data.subarray(pos,pos+f.bytes);
    pos+=f.bytes+1;
    return buf;
  });
}

function extract(file, buf) {
  if (buf.includes(0)) return {status:'BINARY'};
  const text=buf.toString('utf8');
  if (text.startsWith('version https://git-lfs.github.com/spec/v1')) return {status:'LFS_POINTER'};
  if (!CODE.test(file) && !DATA.test(file)) return {status:'UNSUPPORTED_LANGUAGE'};
  if (text.includes('\uFFFD')) return {status:'UNREADABLE'};
  try {
    const index=CODE.test(file) ? brain.compactRecord(indexFile(file,text)) : null;
    return {status:index || DATA.test(file) ? 'INDEXED' : 'PARTIALLY_INDEXED', index, facts:require('./graph').facts(file,text,index)};
  } catch { return {status:'PARSE_FAILED'}; }
}

function summarize(revisions, hits, misses) {
  const counts={}, gaps=[];
  for (const r of revisions) {
    if (r.error) gaps.push({source:r.source,ref:r.ref,reason:r.error});
    for (const f of r.files) counts[f.status]=(counts[f.status]||0)+1;
  }
  const pending=counts.PENDING||0;
  const total=Object.values(counts).reduce((a,b)=>a+b,0);
  const status=pending?'PENDING':gaps.length||!total||total!==counts.INDEXED?'PARTIAL':'READY';
  return {status,total,counts,pending,hits,misses,gaps};
}

function scan(id,repos,{resume=false,stopAfter=Infinity,revisions=null,transient=false}={}) {
  const system=manifest(id);
  if (!system.sources.length) throw Error('Register a source before scanning');
  const inputs=revisions || resolveSources(system,repos);
  const token=sha256Value([version,inputs]);
  const job=path.join(folder(id),'jobs',token);
  const db=store(id);
  let hits=0, misses=0, batches=0;
  try {
    const rows=inputs.map(r=>{
      const dir=repos[r.repo]?.checkout;
      if (!r.sha || !dir) return {...r,files:[],error:r.error||'MISSING_REVISION'};
      try {
        const files=inventory(dir,r);
        return {...r,files,...(!files.length?{error:'EMPTY_ROOT'}:{})};
      } catch { return {...r,files:[],error:'TREE_UNREADABLE'}; }
    });
    for (const r of rows) {
      const files=r.files.filter(f=>f.status==='PENDING');
      for (let i=0;i<files.length && batches<stopAfter;) {
        let end=i, bytes=0;
        while (end<files.length && end-i<batchSize && bytes+files[end].bytes<=maxBytes) {
          bytes+=files[end++].bytes;
        }
        const batch=files.slice(i,end);
        const checkpoint=path.join(job,sha256Value([r.source,r.ref,i])+'.json');
        const prior=resume && readJsonIfExists(checkpoint);
        const missing=[];
        for (const f of batch) {
          f.key=sha256Value([version,f.blob,f.path]);
          const cached=db.get(f.key);
          if (cached) { f.status=cached.status; hits++; }
          else missing.push(f);
        }
        if (missing.length) {
          let buffers;
          try { buffers=objects(repos[r.repo].checkout,missing); } catch { buffers=[]; }
          db.batch(()=>{
            for (const [j,f] of missing.entries()) {
              const value=buffers[j] ? extract(f.path,buffers[j]) : {status:'UNREADABLE'};
              if (!['UNREADABLE','PARSE_FAILED'].includes(value.status)) db.put(f.key,value);
              f.status=value.status;
              misses++;
            }
          });
        }
        if (!transient && (!prior || missing.length)) writeJsonAtomic(checkpoint,{count:batch.length});
        i=end;
        batches++;
        if (!transient && fs.existsSync(path.join(folder(id),'pause'))) stopAfter=batches;
      }
    }
    const result={token,revisions:rows,coverage:summarize(rows,hits,misses)};
    if(transient) return result;
    writeJsonAtomic(report(id), result);
    return result.coverage;
  } finally { db.close(); }
}

function command(action,id,args,repos=require('../github').reposConfig().repos) {
  if (action==='graph') return require('./graph').inspect(id);
  if (action==='coverage') return coverage(id);
  if (action==='pause') { writeJsonAtomic(path.join(folder(id),'pause'),true); return {requested:true}; }
  if (['scan','resume','retry'].includes(action)) {
    if (args.mode && args.mode!=='quick') throw Error('Only quick scan is supported');
    fs.rmSync(path.join(folder(id),'pause'),{force:true});
    return scan(id,repos,{resume:action!=='scan'});
  }
  return require('./store').registry(action,id,args,repos);
}
module.exports={scan,command,coverage,inventory,resolveSources,report,objects,extract,version};
