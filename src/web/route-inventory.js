'use strict';
// Optional dashboard-only parsers. Never resolve modules from reviewed projects.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { createHash } = require('node:crypto');

function rootId(url) {
  if (typeof url !== 'string' || !/^https?:\/\/[\w.-]+(?::\d+)?(?:\/[\w-]+)*$/.test(url)) throw Error();
  return createHash('sha256').update(url).digest('hex');
}

// Read regular Git blobs by object ID. Bound both the tree listing and payload.
function sources(cwd, sha, client, scope) {
  if (!cwd || !fs.existsSync(cwd) || !/^[a-f0-9]{40}$/.test(sha)) throw Error();
  const run = (args,input)=>execFileSync('git',args,{cwd,input,windowsHide:true,timeout:8000,
    stdio:['pipe','pipe','pipe'],maxBuffer:5*1024*1024,env:{...process.env,GIT_NO_REPLACE_OBJECTS:'1',
      GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
  const decode = bytes=>new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const tree = run(['ls-tree','-rz',sha,'--',...(scope === 'java' ? ['src/main/java'] : client ? ['src/app','src/environments/environment.ts'] : ['.'])]);
  const files = [];
  for (const entry of decode(tree).split('\0')) {
    if (!entry) continue;
    const file = entry.slice(entry.indexOf('\t')+1);
    if (scope === 'java') {
      if (!file.endsWith('.java')) continue;
    } else if (scope === 'forms') {
      if (!/(?:[-.]form|form-utils)\.ts$/.test(file)) continue;
    } else if (scope === 'components') {
      if (!file.endsWith('.component.ts')) continue;
    } else if (client ? !(file.endsWith('.service.ts') || file === 'src/environments/environment.ts') :
      !/(^|\/)openapi\.ya?ml$/i.test(file)) continue;
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(entry);
    if (!match || !/^[\w./-]+$/.test(file)) throw Error();
    files.push({file,id:match[1]});
  }
  if (!files.length || files.length > (scope ? 1000 : 101) || (!scope && !client && files.length !== 1)) throw Error();
  const bytes = run(['cat-file','--batch'],files.map(f=>f.id+'\n').join(''));
  let offset = 0;
  for (const f of files) {
    const nl = bytes.indexOf(10,offset);
    const [id,type,length] = bytes.toString('ascii',offset,nl).split(' ');
    const end = nl+1+Number(length);
    if (nl < 0 || id !== f.id || type !== 'blob' || bytes[end] !== 10 || Number(length) > 1048576) throw Error();
    f.text = decode(bytes.subarray(nl+1,end));
    offset = end+1;
  }
  return files;
}

function inventory(source, client) {
  let parse;
  try {
    parse = client ? require('../../tools/route-parsers/angular') : require('../../tools/route-parsers/openapi');
  } catch {
    return {error:'Install the optional parsers in ARW with npm ci --ignore-scripts --prefix tools/route-parsers and restart the dashboard.'};
  }
  function read(sha) {
    try {
      const files = sources(source.checkout,sha,client);
      const rows = parse(files,rootId);
      if (rows.length > 500) throw Error();
      const lines = new Map(files.map(f=>[f.file,f.text.split('\n')]));
      for (const row of rows) {
        row.quote = lines.get(row.file)[row.line-1]?.trim();
        if (!row.quote || row.quote.length > 512 || row.path?.length > 512 || row.route?.length > 512) throw Error();
      }
      return rows;
    } catch { return null; }
  }
  return {base:read(source.base_sha),head:read(source.head_sha)};
}

module.exports = {inventory,rootId,sources};
