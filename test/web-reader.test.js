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
