'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {parse,replay,audit}=require('../scripts/lean/t1');
function read(start,end,revision='head',content='a long enough example of a line') {
  const rows=Array.from({length:end-start+1},(_,i)=>(i+start)+'| '+content);
  return {tool:'arw_read_lines',group:1,args:{path:'a.java',start,end,revision},
    text:['a.java ('+revision+') lines '+start+'-'+end+' of 200:',...rows].join('\n')};
}

test('match path, revision, number and bytes only within one attempt',()=>{
  const calls=[read(1,5),read(1,5,'base'),read(5,8),read(1,5,'head','different'),read(1,8)];
  const out=replay(calls,[]);
  assert.deepEqual(out.map(x=>x.repeated),[0,0,1,0,8]);
  assert.match(out[4].reuse,/MCP #1 lines 1-5/);
  assert.match(out[4].reuse,/MCP #3 lines 6-8/);
  assert.equal(replay([calls[4]],[])[0].repeated,0);
});

test('incomplete input, error and malformed lines preserve the original',()=>{
  const x=read(1,5);
  for (const v of [{...x,error:true},{...x,text:x.text+'\n(truncated)'},{...x,text:x.text.replace('2|','3|')}]) {
    assert.equal(parse(v),null);
    assert.equal(replay([v],[])[0].reuse,v.text);
  }
});

test('narrow only a wide read containing one complete changed head range',()=>{
  const changed=[{path:'a.java',lines:[10,20]}];
  const out=replay([read(1,100),read(1,99),read(12,112),read(1,100,'base')],changed);
  assert.deepEqual(out.map(x=>x.retained.length),[21,99,101,100]);
  assert.equal(replay([read(1,100)],changed.concat(changed))[0].retained.length,100);
});

test('audit counts resume usage, flags lost anchors and leaves unobserved evidence separate',()=>{
  const r={usage:{input_tokens:10,cached_input_tokens:5}};
  const jobs=[{r:{...r,mode:'full'},unit:{checks:['a']},calls:[read(1,100)]},
    {r:{...r,mode:'resume'},calls:[]}];
  const evidence=[1,15,200].map(n=>({path:'a.java',start_line:n,end_line:n}));
  const {totals,metrics}=audit(jobs,[{path:'a.java',lines:[10,20]}],evidence,{chars:s=>s.length});
  assert.deepEqual([totals.input,totals.retryInput,totals.covered,totals.lostQuotes],[20,10,2,1]);
  assert.equal(metrics.chars.wideCeiling.once,0);
});
