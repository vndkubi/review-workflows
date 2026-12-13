'use strict';
// Only these checked-in source templates may be executed. No path, scenario
// source, classpath or command from the reviewed repository enters this file.
const crypto=require('node:crypto');
const cases=[];
const groups=['identity','lifecycle','overwrite','dependency','guard','api','persistence','async','ui'];
const sizes=[12,12,12,10,12,10,10,10,12];
const effects=['store','publish','send','render','configure','enable'];
function template(group,i,label,head){
  const x=head?i+2:i+1;
  const different=label==='DIFFERENT',unknown=label==='UNKNOWN';
  const effect=effects[i%effects.length];
  const target='Record.'+effect;
  let member='int value;', init='',setup='Box a=new Box();',write='a.value='+x+';',body='return a.value;';
  switch(group){
    case 'identity':
      setup+='Box b=new Box(); Box alias=a;';
      write='alias.value='+x+';';
      body='return '+(different?'a':'b')+'.value;';break;
    case 'lifecycle':
      if(i%3===0)member='int value='+x+';';
      else if(i%3===1)init='{value='+x+';}';
      else init='Box(){value='+x+';}';
      write='';body=(different?'':'a.value=7;')+'return a.value;';break;
    case 'overwrite':
      body=(different?'if(!allow) ':'')+'a.value=12;return a.value;';break;
    case 'dependency':
      body='int captured=a.value;return twice('+(different?'captured':'0')+');';break;
    case 'guard':
      body='if(allow && a.value > '+(different?i+1:i+8)+')return 1;return 0;';break;
    case 'api':
      body='if(a.value=='+(different?i+2:i+7)+')throw new IllegalStateException();return 0;';break;
    case 'persistence':
      body='Record.'+['store','publish','send'][i%3]+'('+(different?'a.value':'42')+'); return 1;';break;
    case 'async':
      body='Record.enqueue('+(different?'a.value':'1')+');return 0;';break;
    case 'ui':
      body='if(a.value > '+(different?i+1:i+10)+')Record.'+['render','enable','configure'][i%3]+'(1); return 0;';break;
  }
  if(unknown)body=['for(int j=0;j<2;j++)a.value++;return a.value;',
    'return Integer.reverse(a.value);','try{return a.value;}finally{Record.send(0);}',
    'return Record.opaque(a.value);'][i%4];
  return 'static final class Box { '+member+init+' }\n'+
    'static int twice(int n){return n*2;}\n'+
    'public static int run(boolean allow){'+setup+write+body+'}';
}
for(const [g,group] of groups.entries()){
  const n=sizes[g];
  for(let i=0;i<n;i++){
    const id='S'+String(cases.length).padStart(3,'0');
    const label=i>=n-2-(g===0||g===1?1:0)?'UNKNOWN':i%2===(g===1?1:0)?'DIFFERENT':'EQUAL';
    cases.push({id,group,label,split:(cases.length*37%100)<30?'holdout':'development',
      before:template(group,i,label,false),after:template(group,i,label,true)});
  }
}
function source(side){
 const classes=cases.map(c=>'final class '+c.id+' {\n'+c[side]+'\n}').join('\n');
 const calls=cases.map(c=>'check("'+c.id+'",'+c.id+'::run);').join('\n');
 return classes+'\nfinal class Record {static String result=""; static int opaque(int x){return x;}\n'+
   [...effects,'enqueue'].map(e=>'static void '+e+'(int n){result+="'+e+'="+n+"|";}').join('\n')+
   '}\nclass Runner {interface Test {int run(boolean allow);} static void check(String id,Test f){'+
   'for(boolean arg:new boolean[]{false,true}){Record.result="";String v;try{v="return:"+f.run(arg);}catch(RuntimeException e){v="throw:"+e.getClass().getSimpleName();}'+
   'System.out.println(id+" "+arg+" "+Record.result+v);}} public static void main(String[] args){'+calls+'}}';
}
const digest=crypto.createHash('sha256').update(JSON.stringify(cases)).digest('hex');
module.exports={cases,source,digest};
