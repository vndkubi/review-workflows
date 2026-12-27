'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {tmpDir} = require('./helpers');
const {sha256,sha256Value} = require('../src/lib/util');

function section(name, content, old = name) {
  return 'diff --git a/'+old+' b/'+name+'\n--- a/'+old+'\n+++ b/'+name+'\n@@ -3 +5 @@\n'+content+'\n';
}

function freeze(files, patch) {
  const dir = tmpDir('arw-repeat-');
  const body = {source:{reviewable:files,patch_sha256:sha256(patch)}};
  const digest = sha256Value(body), id = digest.slice(0,16);
  const pointer = {context_id:id,context_digest:digest};
  const rev = path.join(dir,'review','revisions',id);
  fs.mkdirSync(rev,{recursive:true});
  fs.writeFileSync(path.join(dir,'review','context.json'),JSON.stringify(pointer));
  fs.writeFileSync(path.join(rev,'context.json'),JSON.stringify({...body,...pointer}));
  const file = path.join(rev,'review.patch');
  fs.writeFileSync(file,patch);
  return {dir,id,file};
}

test('shared edits count distinct reviewable files and keep separate base and head locations',async()=>{
  const shared = '-oldValue\n+newValue';
  const patch = section('a',shared+'\n still\n+different\n still\n'+shared,'before')+
    section('b',shared)+section('c',shared+' ')+section('ignored','+different');
  const {dir,id} = freeze(['b','a','c'],patch);
  const {readEdits} = require('../src/web/repeated-edits');
  const rows = await readEdits(dir,id);
  assert.deepEqual(rows.map(row=>row.blocks.map(x=>x.files)),[[2],[2,1,2],[1]]);
  const [first,own,last] = rows[1].blocks;
  assert.equal(first.group,rows[0].blocks[0].group);
  assert.equal(first.group,last.group);
  assert.equal(rows[1].base,'before');
  assert.deepEqual(first.removed,[3,3]);
  assert.deepEqual(first.added,[5,5]);
  assert.deepEqual(own.added,[7,7]);
  assert.equal(own.removed,undefined);
  assert.deepEqual(last.added,[9,9]);
  assert(!JSON.stringify(rows).includes('newValue'));
});

test('a repeated edit within one file is not a cross-file match, and unsupported files remain visible',async()=>{
  const {readEdits} = require('../src/web/repeated-edits');
  const patch = section('a','+name\n gap\n+name')+section('b','+name\r')+
    section('c','+}')+section('d','+name\n\\ No newline at end of file')+section('e','-name');
  const {dir,id} = freeze(['a','b','c','d','e','missing'],patch);
  const rows = await readEdits(dir,id);
  assert.deepEqual(rows.map(r=>r?.blocks.map(b=>b.files)??null),[[1,1],[1],[],null,[1],null]);
});

test('edit lookup refuses stale context, changed patch and duplicate paths',async()=>{
  const {readEdits} = require('../src/web/repeated-edits');
  const {dir,id,file} = freeze(['a'],section('a','+value'));
  await assert.rejects(readEdits(dir,'stale'));
  fs.appendFileSync(file,'+more\n');
  await assert.rejects(readEdits(dir,id));
  const duplicate = freeze(['a'],section('a','+value').repeat(2));
  await assert.rejects(readEdits(duplicate.dir,duplicate.id));
});
