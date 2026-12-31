'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { extractLengths } = require('../src/web/contract-lengths');

const html = '<input type="text" name="code" minlength="1" maxlength="20" />';
const diff = (file, before, after) => [
  'diff --git a/'+file+' b/'+file, '--- a/'+file, '+++ b/'+file,
  '@@ -11,'+before.length+' +15,'+after.length+' @@',
  ...before.map(s=>'-'+s), ...after.map(s=>'+'+s), ''
].join('\n');
const yaml = n => ['    code:', '      type: string', '      minLength: '+n, '      maxLength: '+n];

test('contract hints keep both sides, files and hunk coordinates separate', () => {
  const found = extractLengths(diff('field.html',[html],[]) + diff('form.ts',[],[
    'minLength(path.code, 10);','maxLength(path.code, 10);'
  ]) + diff('openapi.yml', yaml(4),yaml(10)));
  assert.deepEqual(found.map(v=>[v.side,v.field,v.min,v.max,v.file,v.line]), [
    ['base','code',1,20,'field.html',11],['head','code',10,10,'form.ts',15],
    ['base','code',4,4,'openapi.yml',11],['head','code',10,10,'openapi.yml',15]
  ]);
});

test('contract hints omit unsupported expressions, duplicate limits and disconnected evidence', () => {
  for (const after of [yaml(2).concat('      maxLength: 10'),yaml(2).slice(0,3),
    yaml(2).map(l=>l.replace('string','integer')), yaml(2).map(l=>l.replace('2','-1'))]) {
    assert.deepEqual(extractLengths(diff('api.yaml',[],after)),[]);
  }
  for (const row of [html.replace('20','0'),html.replace('20','1e9'),html.replace('name=', 'name="other" name=')]) {
    assert.deepEqual(extractLengths(diff('a.html',[],[row])),[]);
  }
  const min = 'minLength(path.code, 2);', max = 'maxLength(path.code, 5);';
  assert.deepEqual(extractLengths(diff('a.ts',[],[min,max,max])),[]);
  assert.deepEqual(extractLengths(diff('a.ts',[],[min])+diff('b.ts',[],[max])),[]);
  assert.deepEqual(extractLengths(diff('a.ts',[],[min,max.replace('5','size()')])),[]);
});

test('large and incomplete excerpts never provide partial lists of length hints', () => {
  const row = diff('field.html',[],[html]);
  assert.deepEqual(extractLengths(row.repeat(201)),[]);
  assert.deepEqual(extractLengths(row+'\n'.repeat(50000)),[]);
  assert.deepEqual(extractLengths(diff('x.html',[],[html.replace('name="code"','name')])),[]);
  assert.deepEqual(extractLengths(diff('x.html',[],[html.replace('name="code"','name="<b>"')])),[]);
});
