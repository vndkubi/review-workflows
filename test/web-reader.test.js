'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { detailReader } = require('../src/web/detail-reader');

function harness(t) {
  const sent = [];
  const workers = [];
  const reader = detailReader(() => {
    const worker = new EventEmitter();
    worker.postMessage = m => sent.push(m);
    worker.terminate = () => {};
    workers.push(worker);
    return worker;
  });
  t.after(reader.close);
  return {reader, sent, workers, answer: bytes => workers.at(-1).emit('message',{bytes})};
}

test('concurrent sidebar reads share a scan, a later read gets a fresh scan',async t=>{
  const {reader,sent,answer}=harness(t);
  const a=reader.list(), b=reader.list();
  assert.equal(sent.length,1);
  answer('first');
  assert.deepEqual(await Promise.all([a,b]),['first','first']);
  const next=reader.list();
  assert.equal(sent.length,2);
  answer('second');
  assert.equal(await next,'second');
});

// Camel: four clicks used to send all four reads to the worker immediately.
test('queued reads share work, skip abandoned tabs and keep other consumers', async t => {
  const {reader,sent,answer}=harness(t);
  const first=reader.read('a','summary');
  const c=new AbortController();
  const old=reader.read('a','flows',c.signal);
  const one=reader.read('a','impact',c.signal);
  const two=reader.read('a','impact');
  c.abort();
  await Promise.all([assert.rejects(old,{name:'AbortError'}),assert.rejects(one,{name:'AbortError'})]);
  assert.deepEqual(sent,[{id:'a',view:'summary'}]);
  answer('first');
  assert.equal(await first,'first');
  assert.deepEqual(sent[1],{id:'a',view:'impact'});
  answer('second');
  assert.equal(await two,'second');
  assert.equal(sent.length,2);
});

test('reader caps distinct reads and recovers from worker failure', async t=>{
  const {reader,workers,answer}=harness(t);
  const reads=Array.from({length:16},(_,i)=>reader.read(String(i),'summary'));
  assert.throws(()=>reader.read('new','summary'),{status:503});
  const failed=Promise.all(reads.map(p=>assert.rejects(p,/crash/)));
  workers[0].emit('error',Error('crash'));
  await failed;
  const retry=reader.read('new','summary');
  answer('ok');
  assert.equal(await retry,'ok');
});
