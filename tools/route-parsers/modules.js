'use strict';
const {SaxesParser} = require('./node_modules/saxes');
// A declaration is evidence of a path, never of an enabled profile or successful build.
function read(bytes) {
  const reject=()=>{throw Error('unsupported POM')};
  if (bytes.length>524288) reject();
  const xml = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const parser = new SaxesParser({xmlns:true});
  const stack = [], ids=new Set(), modules=new Map(), sections=new Set();
  let namespace, profile, field;
  parser.on('doctype',reject);
  parser.on('xmldecl',d=>{if(d.encoding&&!/^utf-8$/i.test(d.encoding))reject()});
  for(const event of ['comment','processinginstruction','cdata'])parser.on(event,()=>{if(field)reject()});
  parser.on('opentag',node=>{
    if(field||stack.length>=80)reject();
    if(!stack.length){
      namespace=node.uri;
      if(node.local!=='project'||!['','http://maven.apache.org/POM/4.0.0'].includes(namespace))reject();
    }
    stack.push(node.uri===namespace?node.local:'?');
    const chain=stack.join('/');
    if(chain==='project/profiles/profile')profile={names:new Set(),id:null,modules:false};
    if(chain==='project/modules'||chain==='project/profiles'){
      if(sections.has(chain))reject();
      sections.add(chain);
    }
    if(chain==='project/profiles/profile/modules'){
      if(profile.modules)reject();
      profile.modules=true;
    }
    if(['project/modules/module','project/profiles/profile/modules/module','project/profiles/profile/id'].includes(chain)){
      if(Object.keys(node.attributes).length)reject();
      field={id:node.local==='id',value:''};
    }
  });
  parser.on('text',t=>{if(field)field.value+=t});
  parser.on('closetag',()=>{
    if(field){
      const value=field.value.trim();
      if(field.id){
        if(!value||profile.id!==null||ids.has(value))reject();
        ids.add(value);profile.id=value;
      }else if(value.split('/').every(s=>/^[\w.-]+$/.test(s)&&s!=='.'&&s!=='..')){
        if(profile){
          if(profile.names.has(value))reject();
          profile.names.add(value);
        }else{
          if(modules.has(value)&&!modules.get(value).length)reject();
          modules.set(value,[]);
        }
      }
      field=null;
    }
    if(stack.join('/')==='project/profiles/profile'){
      if(profile.modules&&!profile.id)reject();
      for(const m of profile.names){
        if(!modules.has(m))modules.set(m,[profile.id]);
        else if(modules.get(m).length)modules.get(m).push(profile.id);
      }
      profile=null;
    }
    stack.pop();
  });
  parser.write(xml).close();
  return modules;
}
module.exports=read;
