'use strict';
// Mindustry #12594 / Camel #31818: repeated file names and padded source lines.
const test = require('node:test');
const assert = require('node:assert/strict');
const {transform,decode} = require('../src/lib/mcp-compaction');
const grep = 'arw_scoped_grep', read = 'arw_read_lines';
const path = 'src/a-long-name/Đơn hàng.java';
const hits = [path+':7:  FILE fake',path+'-8-\tfoo', '--', path+':22:đơn hàng'].join('\n');
const body = ['   a  ','\tb','', '   ', 'λ', 'x| y', '--','FILE fake',' 1| fake', '🙂', 'y','z'];
const source = path+' (base) lines 1-12 of 19:\n'+body.map((s,i)=>String(i+1).padStart(2)+'| '+s).join('\n');
test('per-tool modes, exact UTF-8 round trip, every line remains visible',()=>{
  for (const [tool,text,mode] of [[grep,hits,'grep'],[read,source,'read']]) {
    for (const flag of ['off','grep','read','both','invalid']) {
      const out=transform(tool,text,flag);
      assert.equal(decode(out),text);
      if(flag===mode||flag==='both'){
        assert.ok(Buffer.byteLength(out.text)<Buffer.byteLength(text));
        if(tool===read)assert.deepEqual(out.text.split('\n').slice(1),body.map((v,i)=>(i+1)+'|'+v));
        else assert.ok(out.text.includes('FILE '+path+'\n:7:  FILE fake\n-8-\tfoo'));
      }else assert.equal(out.text,text);
    }
  }
});
test('ambiguous paths, truncated output, missing rows, CRLF, errors and short replies stay intact',()=>{
  for(const s of [hits.replaceAll(path,'src-123-dir/x.java'),hits.replaceAll(path,'"quoted name"'),
    hits.replaceAll(path,'a:42:b'),hits.replaceAll('\n','\r\n'),hits+'\n... (truncated at 12288 chars)',
    '(no matches)','x:1:a',source.replace('10|','11|'),source.replaceAll('\n','\r\n'),
    source+'\n... (truncated at 16384 chars)']){
    for(const t of [read,grep]) assert.equal(transform(t,s,'both').text,s);
  }
  assert.equal(transform(grep,hits,'both',true).text,hits);
  assert.equal(transform('other',hits,'both').text,hits);
});

test('real handler honors manifest, read revision, grep caps and error paths without source telemetry',()=>{
  const {createHandler}=require('../src/lib/mcp-graph-server');
  const {dir,base,head}=require('./helpers').makeRepo();
  const manifest={checkout:dir,base_sha:base,head_sha:head};
  const stats={};
  const plain=createHandler(manifest), compact=createHandler({...manifest,mcp_compaction:'both'},stats);
  const call=(h,name,args)=>h({id:1,method:'tools/call',params:{name,arguments:args}}).result;
  const file='src/main/java/com/acme/OrderService.java';
  for(const revision of ['base','head']){
    const args={path:file,revision,start:1,end:2000};
    const a=call(plain,read,args),b=call(compact,read,args);
    assert.equal(decode({format:'numbered',text:b.content[0].text}),a.content[0].text);
  }
  const args={pattern:'public',path_prefix:file,max_hits:2};
  const a=call(plain,grep,args),b=call(compact,grep,args);
  assert.equal(decode({format:'grouped',text:b.content[0].text}),a.content[0].text);
  for(const [tool,args] of [[read,{path:'../secret'}],[grep,{pattern:'noSuchMatchXYZ'}],[grep,{pattern:''}]]){
    assert.deepEqual(call(compact,tool,args),call(plain,tool,args));
  }
  assert.equal(stats[read].fallbacks.error,1);
  assert.equal(stats[grep].fallbacks.empty,1);
  assert.ok(!JSON.stringify(stats).includes('OrderService'));
});
test('frozen mode is opt-in and unknown input falls back to off',()=>{
  const {mode}=require('../src/lib/mcp-compaction');
  assert.equal(mode({}),'off');
  assert.equal(mode({ARW_MCP_COMPACTION:'unknown'}),'off');
  const {executionManifest}=require('../src/lib/freeze');
  const old=process.env.ARW_MCP_COMPACTION;
  try {
    for (const flag of ['off','grep','read','both']) {
      process.env.ARW_MCP_COMPACTION=flag;
      assert.equal(executionManifest().mcp_compaction,flag);
    }
  } finally {
    if(old===undefined) delete process.env.ARW_MCP_COMPACTION;
    else process.env.ARW_MCP_COMPACTION=old;
  }
});
test('stdio diagnostics stay on stderr, contain only aggregates and cannot change tool output',()=>{
  const {spawnSync}=require('node:child_process');
  const fs=require('node:fs');
  const file=require('node:path').join(require('./helpers').tmpDir('arw-d3-'),'manifest.json');
  fs.writeFileSync(file,JSON.stringify({mcp_compaction:'both'}));
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:read,arguments:{path:'../private'}}};
  const result=spawnSync(process.execPath,[require.resolve('../src/lib/mcp-graph-server'),file],{
    input:JSON.stringify(request)+'\n',encoding:'utf8',windowsHide:true,
  });
  assert.equal(result.status,0);
  assert.equal(JSON.parse(result.stdout).result.isError,true);
  assert.ok(!result.stderr.includes('private'));
  const stats=JSON.parse(result.stderr.trim().replace(/^\[MCP_COMPACTION\] /,''));
  assert.equal(stats[read].fallbacks.error,1);
  assert.equal(stats[read].original_bytes,stats[read].sent_bytes);
});
