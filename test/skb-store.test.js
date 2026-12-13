'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fixture } = require('./fixtures/skb');

test('System registry handles multiple roots, invalid paths, revisions and independent stores', t => {
  const { root, repos } = fixture(t);
  process.env.ARW_RUNS_DIR = path.join(root, 'runs');
  const { registry, store } = require('../src/lib/skb/store');
  for (const backend of ['pack', 'auto']) {
    const id = 'shop-' + backend;
    const run = (action, args = {}) => registry(action, id, args, repos);
    run('init', { backend });
    assert.throws(() => run('init'));
    const src = { repo: 'example/client', role: 'web' };
    run('add-source', src);
    assert.throws(() => run('add-source', src));
    assert.throws(() => run('add-source', { ...src, id: 'escape', root: '../server' }));
    assert.throws(() => run('add-source', { ...src, id: 'bad', ref: '--help' }));
    run('add-source', { ...src, id: 'sdk', root: 'sdk', role: 'sdk', refs: 'v1,HEAD' });
    assert.equal(run('sources').length, 2);
    assert.equal(run('sources')[0].tracking_ref, 'master');
    run('update-source', { id: 'sdk', refs: 'v1' });
    assert.deepEqual(run('sources')[1].supported_refs, ['v1']);
    const db = store(id);
    assert.equal(db.get('test'), null);
    db.put('test', { id });
    db.close();
    const again = store(id);
    assert.deepEqual(again.get('test'), { id });
    again.close();
    run('remove-source', { id: 'sdk' });
    assert.equal(run('sources').length, 1);
  }
  assert.throws(() => registry('init', '../outside', {}, repos));
});
