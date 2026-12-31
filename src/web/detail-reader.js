'use strict';
// A single reader per dashboard keeps synchronous snapshot checks and JSON work
// off the HTTP thread without loading several large graphs into memory at once.
const { Worker, parentPort, workerData, SHARE_ENV } = require('node:worker_threads');
const { prDetail, listRuns, httpError } = require('./data');

if (workerData?.arwDetailReader) {
  parentPort.on('message', async ({ id, view }) => {
    try {
      const result = id === undefined ? listRuns() : await prDetail(id, view);
      const bytes = new TextEncoder().encode(JSON.stringify(result));
      parentPort.postMessage({ bytes }, [bytes.buffer]);
    } catch (err) {
      parentPort.postMessage({ error: err.message, status: err.status });
    }
  });
}

function detailReader(createWorker = () => new Worker(__filename, { workerData: { arwDetailReader: true }, env: SHARE_ENV })) {
  let worker;
  let scan;
  const pending = [];
  let active;
  function finish(task, error, value) {
    for (const client of task.clients) {
      client.signal?.removeEventListener('abort', client.abort);
      if (error) client.reject(error);
      else client.resolve(value);
    }
  }
  function stop(error) {
    const old = worker;
    worker = null;
    old?.terminate();
    if (active) finish(active, error);
    active = null;
    for (const task of pending.splice(0)) finish(task, error);
  }
  function dispatch() {
    if (active || !pending.length) return;
    active = pending.shift();
    if (!worker) {
      const reader = createWorker();
      worker = reader;
      reader.on('message', ({ bytes, status, error }) => {
        if (worker !== reader) return;
        finish(active, bytes ? null : httpError(status || 500, error), bytes);
        active = null;
        dispatch();
      });
      reader.on('error', err => { if (worker === reader) stop(err); });
      reader.on('exit', () => { if (worker === reader) stop(new Error('Detail reader stopped')); });
    }
    worker.postMessage({ id: active.id, view: active.view });
  }
  function read(id, view, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    // Only share queued reads. A running read may predate a gate or a new revision.
    let task = id !== undefined && pending.find(t => t.id === id && t.view === view);
    if (!task) {
      if (pending.length + Number(Boolean(active)) >= 16) throw httpError(503, 'Detail reader busy. Retry shortly.');
      task = { id, view, clients: new Set() };
      pending.push(task);
    }
    return new Promise((resolve, reject) => {
      const client = { resolve, reject, signal, abort() {
        task.clients.delete(client);
        if (!task.clients.size && task !== active) pending.splice(pending.indexOf(task), 1);
        reject(signal.reason);
      } };
      task.clients.add(client);
      signal?.addEventListener('abort', client.abort, { once:true });
      try { dispatch(); } catch (err) { stop(err); }
    });
  }
  function list() {
    if (!scan) {
      const current = read().finally(() => { if (scan === current) scan = null; });
      scan = current;
    }
    return scan;
  }
  return { read, list, invalidate: () => { scan = null; }, close: () => stop(new Error('Dashboard closed')) };
}

module.exports = { detailReader };
