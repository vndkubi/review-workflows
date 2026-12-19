'use strict';
const fake = require('./fake-review-executor');
module.exports = async opts => {
  const p = opts.prompt;
  if (process.env.ARW_TEST_REPLY === 'hang') return new Promise(() => setInterval(() => {}, 1000));
  if (process.env.ARW_TEST_REPLY === 'invalid' ||
      (process.env.ARW_TEST_REPLY === 'mixed' && opts.reviewLabel === 'V0-technical')) return { ok: true, output: '{', elapsed_ms: 1 };
  if (['b7','b71-repair'].includes(process.env.ARW_TEST_REPLY) && opts.recordProgress!=null) {
    const {keys}=JSON.parse(p.match(/^B7 ASSIGNMENT: (.+)$/m)[1]);
    const evidence=[{kind:'code',revision:'reviewed',path:'price.js',start_line:1,end_line:1,quote:'export const price = 2;'}];
    const note='The price constant is now 2. Verified consumers of the changed export.';
    const records=keys.map(k=>k==='flow'?{kind:'flow',value:{summary:note,evidence}}:
      k.startsWith('file:')?{kind:'file',value:{id:k,disposition:'reviewed',note,evidence}}:
      {kind:'check',value:{viewpoint:k,verdict:'pass',note,evidence}});
    if (process.env.ARW_TEST_REPLY==='b71-repair') {
      const api=require('../../src/lib/reviewer-records');
      const manifest=require('../../src/lib/util').readJson(opts.mcpServer.args[1]);
      const handler=require('../../src/lib/mcp-graph-server').createHandler(manifest);
      const invoke=(name,args)=>handler({id:1,method:'tools/call',params:{name,arguments:args}}).result;
      const file=records.some(r=>r.kind==='file');
      if(!p.includes('arw_submit_records')||!manifest.reviewer_records.batch) throw Error('Missing B7.1 relay');
      const wrong=file&&!p.includes('R2: Recheck');
      if(wrong) evidence[0].quote='unverified quote';
      for(const kind of ['file','check','flow']) {
        const rows=records.filter(r=>r.kind===kind);
        if(!rows.length) continue;
        const tool=kind==='flow'?'arw_complete_unit':'arw_submit_records';
        const args=kind==='flow'?{row:rows[0].value}:{records:rows};
        const result=invoke(tool,args);
        if(result.isError) throw Error(result.content[0].text);
        const batch=api.event({type:'item.completed',item:{type:'mcp_tool_call',server:'arw_graph',
          tool,status:'completed',arguments:args,result}});
        opts.onCheckpoint({records:batch});
      }
      const pending=JSON.parse(invoke('arw_get_pending',{}).content[0].text).pending;
      if(Boolean(pending.length)!==wrong) throw Error('Host pending mismatch');
    } else opts.onCheckpoint({records});
    return {ok:true,output:'{"done":true}',elapsed_ms:1};
  }
  if (!p.includes('JOB: coordinator synthesis')) {
    const res = await fake(opts);
    if (!res.ok || process.env.ARW_TEST_REPLY === 'unresolved') return res;
    if (process.env.ARW_TEST_REPLY === 'progress-busy' && opts.reviewLabel === 'V0-technical') {
      const fs = require('node:fs'), rename = fs.renameSync;
      const blocked = new Map();
      fs.renameSync = (from, to) => {
        if (/[\\/](receipts|jobs)\.json$/.test(to)) {
          if (!blocked.has(to)) {
            blocked.set(to, from);
            throw Object.assign(Error('fixture progress EPERM'), {code:'EPERM'});
          }
          if (blocked.get(to)) {
            if (blocked.get(to) !== from) throw Error('Expected the same temp file');
            console.error('Retried ' + require('node:path').basename(to));
            blocked.set(to, null);
          }
          if (blocked.size === 2 && ![...blocked.values()].some(Boolean)) fs.renameSync = rename;
        }
        return rename(from, to);
      };
    }
    if (process.env.ARW_TEST_REPLY === 'ledger-busy' && opts.reviewLabel === 'V0-technical') {
      // Simulate a long call returning over the soft cap, then a Windows
      // sharing violation just as the next job records the budget stop.
      res.usage = {input_tokens:60000, output_tokens:5};
      const fs = require('node:fs');
      const rename = fs.renameSync;
      fs.renameSync = (from,to) => {
        if (to.endsWith('ledger.json') && JSON.parse(fs.readFileSync(from,'utf8')).stop) {
          fs.renameSync = rename;
          console.error('Fixture ledger sharing violation');
          throw Object.assign(Error('fixture EPERM'),{code:'EPERM'});
        }
        return rename(from,to);
      };
    }
    const packet = JSON.parse(res.output);
    if (process.env.ARW_TEST_REPLY==='b7' && /^QF/.test(packet.unit_id)) {
      for (const row of packet.coverage.filter(r=>r.id.startsWith('viewpoint:'))) {
        if (!p.includes(row.id+' ')) throw Error('Missing question '+row.id);
        const head={kind:'code',path:'price.js',start_line:1,end_line:1,quote:'export const price = 2;'};
        row.disposition='reviewed';
        row.note='Compared fixture constant with its previous value';
        row.evidence=row.id==='viewpoint:Q7'?[head,{...head,revision:'base',quote:'export const price = 1;'}]:[head];
      }
    }
    if (process.env.ARW_TEST_REPLY==='study-ref' && opts.onCheckpoint) {
      const group=JSON.parse(p.match(/^<<<UNTRUSTED group data .*\n(.+)$/m)[1]);
      const ref=group.starts.find(s=>s.revision==='reviewed').ref;
      if(!ref || !p.includes('arw_diff_batch')) throw Error('Study transport unavailable');
      packet.coverage.find(r=>r.id==='file:price.js').evidence=[ref];
    }
    if (process.env.ARW_TEST_REPLY?.startsWith('checkpoint') && opts.onCheckpoint) {
      if (process.env.ARW_TEST_REPLY==='checkpoint-resume' && !p.includes('"saved":[{"chunk"'))
        throw Error('Missing accepted draft');
      opts.onRead('price.js');
      opts.onRead('price.js');
      opts.onRead('not-assigned');
      opts.onCheckpoint({chunk:packet.unit_id+'.1',coverage:packet.coverage.filter(r=>r.id.startsWith('file:')),concerns:[]});
      if (process.env.ARW_TEST_REPLY==='checkpoint-cut') return {ok:true,output:'{',elapsed_ms:1};
    }
    for (const row of packet.viewpoint_verdicts || []) {
      row.verdict = 'pass';
      row.note = 'Checked the fixture constant against the expected price of 2';
      row.evidence = [{ kind: 'code', path: 'price.js', start_line: 1, end_line: 1, quote: 'export const price = 2;' }];
    }
    return { ...res, output: JSON.stringify(packet) };
  }
  return { ok: true, elapsed_ms: 1, output: JSON.stringify({
    schema_version: '1.0', context_digest: 'x', role: 'coordinator', packet_refs: [], aliases: [],
    overview: [{ flow: 'Pricing', change: 'Price changed', finding_ids: [], evidence: [
      { kind: 'code', path: 'price.js', start_line: 1, end_line: 1, quote: 'export const price = 2;' }] }],
    unverified: [], recommendation: p.match(/recommendation computed by the runtime \(copy it\): "(\w+)"/)[1],
  }) };
};
