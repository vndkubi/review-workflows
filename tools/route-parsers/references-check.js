'use strict'
const test=require('node:test'), a=require('assert/strict'),{descriptor,references}=require('./references')
const xml=s=>Buffer.from('<project>'+s+'</project>'),id=(artifact,group='example',version='2')=>'<groupId>'+group+'</groupId><artifactId>'+artifact+'</artifactId><version>'+version+'</version>'
const ga='<groupId>example</groupId><artifactId>shared</artifactId>'
const dep=s=>'<dependency>'+ga+s+'</dependency>',deps=s=>'<dependencies>'+s+'</dependencies>',wrap=s=>deps(dep(s))

function check(name,body,want=null,options={}) {
  test(name,()=>{
    const root=xml('<modules><module>shared</module><module>client</module>'+
      (options.extra?'<module>other</module>':'')+'</modules>');
    const consumer=xml(id('client')+'\n'+body), producer=xml(options.producer||id('shared'));
    if (options.reject) return a.throws(()=>descriptor(consumer));
    const map=new Map([['pom.xml',descriptor(root)],['shared/pom.xml',descriptor(producer)]]);
    map.set('client/pom.xml',descriptor(consumer));
    if (options.extra) map.set('other/pom.xml',descriptor(xml(options.extra)));
    const links=references(map,new Set(options.changed||['shared/pom.xml']));
    a.deepEqual(links.map(x=>x.version),want?[want]:[],name);
    if (want) a.equal(links[0].line,2);
  });
}
check('omitted',wrap(''),'omitted')
check('same',wrap('<version>2</version>'),'same literal')
check('expression',wrap('<version>$'+'{project.version}</version>'),'expression')
check('runtime',wrap('<scope>runtime</scope>'),'omitted')
check('multiline',wrap('').replace('<dependency>','<dependency\n >'),'omitted')
check('parent group',wrap(''),'omitted',{producer:'<parent>'+id('parent')+'</parent><artifactId>shared</artifactId>'})
check('different group',wrap('').replace('example','unrelated'))
check('unresolved group',wrap('').replace('example','$'+'{my.group}'))
check('same artifact different group',wrap(''),'omitted',{extra:id('shared','other')})
check('duplicate producer',wrap(''),null,{extra:id('shared','example','3')})
check('same consumer',wrap('').replace('shared','client'),null,{changed:['client/pom.xml']})
check('unchanged producer',wrap(''),null,{changed:[]})
check('mismatched literal',wrap('<version>1</version>'))
check('range',wrap('<version>[1,4)</version>'))
check('unresolved producer version',wrap('<version>2</version>'),null,{producer:id('shared','example','$'+'{revision}')})
check('import',wrap('<scope>import</scope><type>pom</type>'))
check('war',wrap('<type>war</type>'))
check('classified',wrap('<classifier>special</classifier>'))
for(const scope of ['provided','system','test'])check(scope,wrap('<scope>'+scope+'</scope>'))
check('managed','<dependencyManagement>'+wrap('')+'</dependencyManagement>')
check('profile','<profiles><profile><id>prod</id>'+wrap('')+'</profile></profiles>')
check('plugin','<build><plugins><plugin>'+wrap('')+'</plugin></plugins></build>')
check('foreign',wrap('').replace('<dependency>','<dependency xmlns="urn:foreign">'))
check('foreign group',wrap('').replace('<groupId>','<groupId xmlns="urn:foreign">'))
check('duplicate dependencies',deps(dep('')+dep('')))
check('unclosed',wrap('')+'<bad>',null,{reject:true})
check('duplicate groupId',wrap('<groupId>other</groupId>'),null,{reject:true})
check('mixed text',wrap('').replace('shared','sha<x/>red'),null,{reject:true})
check('duplicate sections',wrap('')+wrap(''),null,{reject:true})
check('foreign test scope',wrap('<scope xmlns="urn:foreign">test</scope>'),'omitted')
