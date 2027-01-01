'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const parse = require('./modules');
const wrap = body=>Buffer.from('<project>'+body+'</project>');
const modules = name=>'<modules><module>'+name+'</module></modules>';
const profile = id=>'<profile><id>'+id+'</id>'+modules('api')+'</profile>';

test('literal module paths keep named conditions and ignore unrelated configuration',()=>{
  const contents = modules('app/ui')+'<profiles>'+profile('android')+profile('ios')+'</profiles>';
  assert.deepEqual([...parse(wrap(contents+'<build>'+modules('example')+'</build>'))],
    [['app/ui',[]],['api',['android','ios']]]);
  for(const value of ['../x','x//y','/x','./x','x\\y','$'+'{name}']) assert.equal(parse(wrap(modules(value))).size,0);
  assert.equal(parse(wrap('<modules xmlns="urn:foreign"><module>api</module></modules>')).size,0);
});

test('malformed, ambiguous and oversized descriptors do not yield partial declarations',()=>{
  const body = modules('api');
  for(const xml of [wrap(body+body),wrap('<profiles>'+profile('qa')+profile('qa')+'</profiles>'),
    wrap(modules('a<x/>pi')),wrap(body+'<bad>'),wrap('<profiles>'+profile('')+'</profiles>'),
    Buffer.from('<!DOCTYPE project><project/>'),Buffer.alloc(524289),Buffer.from([255])]){
    assert.throws(()=>parse(xml));
  }
});
