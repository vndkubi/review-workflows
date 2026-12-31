'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const declarations = require('./maven');
const wrap = body=>'<project xmlns="http://maven.apache.org/POM/4.0.0"><build><plugins><plugin>'+
  '<executions><execution><configuration>\n'+body+'\n</configuration></execution></executions></plugin></plugins></build></project>';
const field = '<inputSpec>src/main/resources/openapi.yaml</inputSpec>';

test('Maven execution declarations retain line, literal path and module',()=>{
  const xml = wrap(field+'\n<specificationUri>${project.basedir}/test/openapi.yml</specificationUri>');
  assert.deepEqual(declarations('api/pom.xml',xml),[
    {file:'api/src/main/resources/openapi.yaml',tag:'inputSpec',line:2},
    {file:'api/test/openapi.yml',tag:'specificationUri',line:3}
  ]);
  assert.equal(declarations('pom.xml',wrap(field+field)).length,2);
});

test('comments, inactive contexts, alternate namespaces, indirect paths and mixed text cannot bind',()=>{
  for (const xml of [
    wrap('<!--'+field+'-->'),wrap('<nested>'+field+'</nested>'),
    wrap(field).replace('<build>','<profiles><profile><build>').replace('</build>','</build></profile></profiles>'),
    wrap(field).replace('<plugins>','<pluginManagement><plugins>').replace('</plugins>','</plugins></pluginManagement>'),
    wrap(field.replace('<inputSpec>','<inputSpec xmlns="urn:other">')),
    wrap(field.replace('src','src<!-- foo -->')),wrap(field.replace('src','<x/>src')),
    ...['../','/','file:','https://x/','${other}/','./','x//','x\\'].map(prefix=>wrap(field.replace('src',prefix+'src')))
  ]) assert.deepEqual(declarations('pom.xml',xml),[]);
});

test('invalid XML, DTDs and partial documents fail as a whole',()=>{
  for (const xml of [wrap(field)+'<', '<!DOCTYPE project>'+wrap(field),wrap(field).slice(0,-3)])
    assert.throws(()=>declarations('pom.xml',xml));
});
