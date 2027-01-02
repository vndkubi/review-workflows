'use strict';
const {execFileSync}=require('node:child_process');

// Read regular Git blobs in one batch per commit. Never follow worktree links.
function sources({cwd,sha},root,role) {
  const git=(args,input)=>execFileSync('git',args,{cwd,input,windowsHide:true,timeout:5000,
    maxBuffer:9*1024*1024,stdio:['pipe','pipe','ignore'],env:{...process.env,
      GIT_LITERAL_PATHSPECS:'1',GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0'}});
  const decode=b=>new TextDecoder('utf8',{fatal:true}).decode(b);
  const paths=role?[root]:[root+'/controllers',root+'/dtos'];
  const entries=decode(git(['ls-tree','-rzl',sha,'--',...paths])).split('\0');
  const files=[],result=new Map();
  let total=0;
  for (const entry of entries) {
    if (role ? !entry.endsWith(role==='web'?'.ts':'.dart') : !/\.(controller|dto)\.ts$/.test(entry)) continue;
    const hit=/^100(?:644|755) blob ([a-f0-9]{40}) +(\d+)\t([\w./-]+)$/.exec(entry);
    if (!hit || hit[3].length>(role?240:360) || !hit[3].startsWith(root+'/')) throw Error();
    const [,id,size,file]=hit;
    total+=Number(size);
    if (files.length>=512 || size>524288 || total>8388608) throw Error();
    files.push({id,size,file});
  }
  if (!files.length || (!role && (!files.some(f=>f.file.startsWith(root+'/controllers/') && f.file.endsWith('.controller.ts')) ||
      !files.some(f=>f.file.startsWith(root+'/dtos/') && f.file.endsWith('.dto.ts'))))) throw Error();
  const bytes=git(['cat-file','--batch'],files.map(f=>f.id+'\n').join(''));
  let pos=0;
  for (const {id,size,file} of files) {
    const header=id+' blob '+size+'\n';
    if (bytes.toString('utf8',pos,pos+header.length)!==header) throw Error();
    pos+=header.length;
    const text=decode(bytes.subarray(pos,pos+Number(size)));
    pos+=Number(size);
    if (bytes[pos++]!==10 || /\0|\r(?!\n)|[\u2028\u2029]/.test(text)) throw Error();
    result.set(file,text);
  }
  if (pos!==bytes.length) throw Error();
  return result;
}
module.exports={sources};
