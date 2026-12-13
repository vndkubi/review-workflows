'use strict';

// Deliberately narrow adapters. Unknown method, runtime prefix or host stays unresolved.
function clients(file,lines,add) {
  const constants=new Map();
  let swiftMethod='GET';
  let alias='';
  for(const [i,raw] of lines.entries()) {
    const line=raw.trim();
    if (!line || /^(\/\/|\/\*|\*)/.test(line)) continue;
    const declaration=/^(?:export\s+)?(?:const|let|val)\s+(\w+)\s*=\s*['"]([^'"]+)['"]\s*;?$/.exec(line);
    if(declaration) constants.set(declaration[1],declaration[2]);
    const method=/\.httpMethod\s*=\s*"([A-Z]+)"/.exec(line);
    if(method) swiftMethod=method[1];
    const retrofit=/@(GET|POST|PUT|DELETE|PATCH)\s*\(\s*"([^"]+)"/.exec(line);
    const axios=/\baxios\.(get|post|put|delete|patch)\s*\((.*)/i.exec(line);
    const fetch=/\bfetch\s*\((.*)/.exec(line);
    const swift=/\bURL\s*\(\s*string:\s*"([^"]+)"/.exec(line);
    let route,verb;
    if(retrofit) [verb,route]=retrofit.slice(1);
    else if(swift && file.endsWith('.swift')) {
      if (lines.slice(i,i+12).some(l=>l.includes('dataTask(') || l.includes('data(for:'))) {
        route=swift[1];
        verb=lines.slice(i,i+12).join('\n').match(/\.httpMethod\s*=\s*"([A-Z]+)"/)?.[1]||swiftMethod;
      }
    } else if(axios || fetch) {
      const args=axios?axios[2]:fetch[1];
      const expr=args.split(/[,)]/)[0].trim();
      const parts=expr.split(/\s*\+\s*/).map(p=>/^['"]([^'"]*)['"]$/.exec(p)?.[1]??constants.get(p));
      if(parts.every(p=>p!==undefined)) route=parts.join('');
      else if(expr.startsWith('\x60') && expr.endsWith('\x60')) route=expr.slice(1,-1).replace(/\$\{[\w.]+\}/g,'{param}');
      const explicit=/\bmethod\s*:\s*["']([a-z]+)["']/i.exec(args)?.[1];
      verb=axios?.[1]||explicit||(/^[^,]*\)/.test(args)?'GET':null);
      if(!route || !verb) add('gap','DYNAMIC_REQUEST',i+1);
    }
    if(route && verb) {
      const clean=route.split(/[?#]/)[0];
      if(clean.startsWith('/') && !clean.startsWith('//')) add('consumer',verb.toUpperCase()+' '+clean,i+1);
      else add('gap','UNMAPPED_SERVICE',i+1);
    }
    alias=/@(?:SerializedName|SerialName|JsonProperty)\("([\w.-]+)"\)/.exec(line)?.[1]||alias;
    const model=/\b(?:val|var|let)\s+(\w+)\s*:\s*([\w<>?[\]]+)/.exec(line) ||
      /^(\w+)(\??):\s*([\w<>[\]]+)/.exec(line)?.map((v,j,m)=>j===2?m[3]+v:v);
    if(model) {
      add('consumer_field',alias||model[1],i+1,{local:model[1],type:model[2],nullable:model[2].includes('?')});
      alias='';
    }
    const coding=/\bcase\s+(\w+)\s*=\s*"([\w.-]+)"/.exec(line);
    if(coding) add('field_alias',coding[2],i+1,{local:coding[1]});
  }
}

function match(nodes,link) {
  const endpoints=new Map();
  for(const n of nodes.filter(n=>n.kind==='endpoint')) {
    const segments=n.name.split('/');
    const key=segments[0]+segments.length;
    if(!endpoints.has(key)) endpoints.set(key,[]);
    endpoints.get(key).push({n,segments});
  }
  for(const n of nodes.filter(n=>n.kind==='consumer')) {
    const parts=n.name.split('/');
    const same=endpoints.get(parts[0]+parts.length)||[];
    const hits=same.filter(({n:provider,segments})=>
      (provider.source!==n.source || n.ref===provider.ref) &&
      segments.every((s,i)=>s===parts[i] || /^\{[^/]+\}$/.test(s) || /^:\w+$/.test(s)));
    const ambiguous=new Set(hits.map(h=>h.n.source+':'+h.n.path+':'+h.n.name)).size>1;
    if(!hits.length) link(n,{id:'missing-'+n.id},'CONSUMES','UNRESOLVED');
    for(const h of hits) link(n,h.n,'CONSUMES',ambiguous?'AMBIGUOUS':'CANDIDATE');
  }
}
module.exports={clients,match};
