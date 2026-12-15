'use strict';
// A single reader per dashboard keeps synchronous snapshot checks and JSON work
// off the HTTP thread without loading several large graphs into memory at once.
const { Worker, parentPort, workerData, SHARE_ENV } = require('node:worker_threads');
const { prDetail, listRuns, httpError } = require('./data');

if (workerData?.arwDetailReader) {
  parentPort.on('message', ({ id, view }) => {
    try {
      const result = id === undefined ? listRuns() : prDetail(id, view);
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
  function stop(error) {
    const old = worker;
    worker = null;
    old?.terminate();
    for (const request of pending.splice(0)) request.reject(error);
  }
  function read(id, view) {
    if (pending.length >= 16) throw httpError(503, 'Detail reader busy. Retry shortly.');
    if (!worker) {
      const reader = createWorker();
      worker = reader;
      reader.on('message', ({ bytes, status, error }) => {
        if (worker !== reader) return;
        const request = pending.shift();
        if (bytes) request.resolve(bytes);
        else request.reject(httpError(status || 500, error));
      });
      reader.on('error', err => { if (worker === reader) stop(err); });
      reader.on('exit', () => { if (worker === reader) stop(new Error('Detail reader stopped')); });
    }
    return new Promise((resolve, reject) => {
      worker.postMessage({ id, view });
      pending.push({ resolve, reject });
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
