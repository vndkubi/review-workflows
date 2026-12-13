'use strict';
const { sha256Value, readJson } = require('../util');
const { store } = require('./store');
const { parseSchemaFile } = require('../schema-reader');
const { stripByLang } = require('../repo-brain');
const verb = /^(get|post|put|delete|patch|head|options)$/i;
const joinRoute = (...parts) => '/' + parts.flatMap(p=>p.split('/')).filter(Boolean).join('/');

// Store identifiers and offsets only. Declaration hints are not proof of a runtime call.
function facts(file,text,index) {
  const out=[];
  const add=(kind,name,line,extra={})=>{
    if (name && name.length<=512) out.push({kind,name,line,...extra});
  };
  const lines=text.split(/\r?\n/);
  if (!index) {
    for(const f of parseSchemaFile(file,text)) add('constraint',f.column || f.table,f.line || 1);
    if (/\.json$/i.test(file)) {
      let spec;
      try { spec=JSON.parse(text); } catch { add('gap','INVALID_JSON',1); }
      if (spec?.openapi || spec?.swagger) {
        for(const [route,methods] of Object.entries(spec.paths || {})) {
          for (const method of Object.keys(methods || {})) if (verb.test(method))
            add('contract',method.toUpperCase()+' '+route,Math.max(1,lines.findIndex(l=>l.includes(JSON.stringify(route)))+1));
        }
      }
    }
    lines.forEach((line,i)=>{
      const table=/\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?["\x60]?([\w.]+)/i.exec(line);
      if (table) {
        add('table',table[1],i+1);
        for(const col of line.slice(line.indexOf('(')+1).split(',')) {
          const m=/^\s*(\w+)\s+([\w.]+)/.exec(col);
          if(m && !/^(primary|constraint|foreign|unique|check)$/i.test(m[1]))
            add('column',table[1]+'.'+m[1],i+1,{type:m[2],required:/not null|primary key/i.test(col)});
        }
      }
      const xml=/<(ejb-name|servlet-class|url-pattern|destinationLookup)>([^<]+)</.exec(line);
      if (xml) add('binding',xml[2],i+1,{binding:xml[1]});
      if (/\.ya?ml$/i.test(file) && /^\s*(openapi|swagger):/.test(line)) add('gap','YAML_SPEC',i+1);
    });
    return out;
  }
  const methods=index.methods || [];
  if (/\.(tsx?|jsx?|mjs|cjs|kt|swift)$/.test(file)) require('./clients').clients(file,lines,add);
  for(const m of methods) add('method',m.name,m.start,{end:m.end,owner:m.owner || ''});
  const stripped=stripByLang(index.lang,text).split('\n');
  let prefix='', inClass=false, route='', alias='', annotations=[];
  for (let i=0;i<lines.length;i++) {
    const line=i+1, raw=lines[i].trim(), code=stripped[i]||'';
    if (!raw || /^(\*|\/\/|\/\*)/.test(raw)) continue;
    const type=/\b(class|interface|enum|record)\s+(\w+)(?:\s+(implements|extends)\s+([\w.]+))?/.exec(code);
    const imp=/^\s*import\s+([\w.*]+)/.exec(code);
    if (imp) add('import',imp[1],line);
    const mapped=/@(?:Path|RequestMapping)\s*\(\s*(?:(?:value|path)\s*=\s*)?"([^"]*)"/.exec(raw);
    if (mapped) {
      if (inClass) route=mapped[1]; else prefix=mapped[1];
    } else if (/@(?:Path|RequestMapping)\s*\(/.test(raw)) {
      add('gap','DYNAMIC_ROUTE',line);
      if (inClass) route='[unresolved]'; else prefix='[unresolved]';
    }
    if(type) {
      inClass=true;
      add(type[1],type[2],line,{relation:type[3]||'',parent:type[4]||''});
      if(type[1]==='enum') {
        for(const value of (code.split('{')[1]||'').split(/[;}]/)[0].split(',')) {
          if (/^\w+$/.test(value.trim())) add('enum_value',type[2]+'.'+value.trim(),line);
        }
      }
    }
    if (file.endsWith('.java')) {
      if(/\bpublic\s+static\s+void\s+main\s*\(/.test(code)) add('cli','main',line);
      const spring=/@(Get|Post|Put|Delete|Patch)Mapping\b(?:\s*\(\s*(?:(?:value|path)\s*=\s*)?"([^"]*)")?/.exec(raw);
      const http=/@(GET|POST|PUT|DELETE|PATCH)\b|RequestMethod\.(GET|POST|PUT|DELETE|PATCH)/.exec(raw);
      if (spring || http) annotations.push({method:(spring?.[1]||http[1]||http[2]).toUpperCase(),path:spring?.[2],line});
      const method=methods.find(m=>m.start===line);
      if (method || /\b(public|protected)\s+[\w<>.,? ]+\s+\w+\s*\(/.test(code)) {
        for(const a of annotations) add('endpoint',a.method+' '+joinRoute(prefix,a.path ?? route),a.line,{handler:method?.name||''});
        annotations=[]; route='';
      }
      const component=/@(Stateless|Stateful|Singleton|Inject|EJB|Transactional|TransactionAttribute|Entity|NotNull|MessageDriven|WebServlet|ApplicationScoped|PersistenceContext|Scheduled)\b/.exec(raw);
      if (component) add('annotation',component[1],line);
      if (/\bonMessage\s*\(/.test(code)) add('listener','onMessage',line);
    }
    const json=/@(?:JsonProperty|SerializedName|SerialName)\s*\(\s*"([^"]+)"/.exec(raw);
    if (json) alias=json[1];
    const field=/^\s*(?:private|public|protected)\s+([\w.<>?]+)\s+(\w+)\s*[;=]/.exec(code);
    if(field) {
      add('field',alias||field[2],line,{type:field[1],local:field[2]});
      alias='';
    }
    const listener=/@(?:KafkaListener|JmsListener|RabbitListener)\s*\(\s*(?:(?:topics|destination|queues)\s*=\s*)?["']([\w.-]+)["']/.exec(raw);
    if(listener) add('listener',listener[1],line);
    const status=/\b(?:HttpStatus\.|Response\.Status\.)([A-Z_]+)/.exec(code);
    if(status) add('error_code',status[1],line);
    const pub=/\.(?:send|publish|emit)\s*\(\s*["']([\w.-]+)["']/.exec(raw);
    if (pub) add('publisher',pub[1],line);
    for (const match of code.matchAll(/\b(\w+)\s*\.\s*(\w+)\s*\(/g)) {
      const [,receiver,name]=match;
      const kind=/^(save|insert|delete|update|write|persist|merge)$/.test(name)?'write':
        /^(get|read|load|find\w*)$/.test(name)?'read':'call';
      add(kind,name,line,{receiver});
    }
    if (/\b(if|require|check)\s*\(/.test(code)) add('guard','condition',line);
    const mutation=/\b(\w+)\.(status|state|balance)\s*=(?!=)/.exec(code);
    if(mutation) add('mutation',mutation[1]+'.'+mutation[2],line);
    const action=/\b(?:onClick|onSubmit)\s*=\s*\{?\s*(\w+)/.exec(code);
    if(action) add('action',action[1],line);
    if (/\b(Class\.forName|\.invoke)\s*\(/.test(code)) add('gap','DYNAMIC_DISPATCH',line);
  }
  if (annotations.length) add('gap','UNBOUND_ROUTE',annotations[0].line);
  return out;
}

function build(rows,db) {
  const nodes=[],edges=[],reverse={},lookup=new Map(),ambiguities={};
  for(const r of rows) for(const file of r.files) {
    if (file.status!=='INDEXED') continue;
    const record=db.get(file.key);
    if (!record) throw Error('Missing indexed facts, rescan required');
    for(const [i,f] of record.facts.entries()) {
      const identity=[r.source,r.ref,file.path,i];
      const n={...f,id:sha256Value(identity),source:r.source,ref:r.ref,sha:r.sha,repo:r.repo,path:file.path,blob:file.blob};
      nodes.push(n);
      const key=JSON.stringify([n.source,n.ref,n.kind,n.name]);
      if (!lookup.has(key)) lookup.set(key,[]);
      lookup.get(key).push(n);
    }
  }
  function link(from,to,kind,status='RESOLVED') {
    edges.push({from:from.id,to:to.id,kind,status,name:from.name});
    (reverse[to.id] ||= []).push(from.id);
  }
  const byFile=new Map();
  for(const n of nodes) {
    const k=JSON.stringify([n.source,n.ref,n.path]);
    if(!byFile.has(k)) byFile.set(k,[]);
    byFile.get(k).push(n);
  }
  for(const items of byFile.values()) {
    const methods=items.filter(n=>n.kind==='method');
    for(const n of items) {
      const enclosing=methods.find(m=>m.line<=n.line && n.line<=m.end);
      if (enclosing && n.kind!=='method') link(enclosing,n,({write:'WRITES',read:'READS',publisher:'PUBLISHES',guard:'GUARDS'})[n.kind]||'CONTAINS');
      if (n.kind==='action') {
        const targets=methods.filter(m=>m.name===n.name);
        for(const target of targets) link(n,target,'CALLS',targets.length===1?'CANDIDATE':'AMBIGUOUS');
      }
      if (n.kind==='endpoint' || n.kind==='listener' || n.kind==='cli' || (n.kind==='annotation' && ['Scheduled','WebServlet'].includes(n.name))) {
        const handler=methods.find(m=>m.line>=n.line && (!n.handler||m.name===n.handler));
        if (handler) link(n,handler,'EXPOSES');
      }
      if (n.kind==='call' || n.parent || n.kind==='publisher') {
        const type=n.parent?(n.relation==='extends'?'class':'interface'):n.kind==='publisher'?'listener':'method';
        const lookupKey=JSON.stringify([n.source,n.ref,type,n.parent||n.name]);
        const candidates=lookup.get(lookupKey)||[];
        const kind=n.parent?n.relation.toUpperCase():n.kind==='publisher'?'SUBSCRIBES':'CALLS';
        if (!candidates.length) {
          const to=sha256Value([n.id,kind,'unresolved']);
          link(n,{id:to},kind,'UNRESOLVED');
        } else if(candidates.length===1) link(n,candidates[0],kind,'CANDIDATE');
        else {
          // A repeated name can have thousands of callers and hundreds of declarations.
          // Keep every target once, and one unresolved grouping per call site.
          const id='group-'+sha256Value(lookupKey);
          if(!ambiguities[id]) {
            ambiguities[id]=candidates.map(c=>c.id);
            for(const c of candidates) (reverse[c.id] ||= []).push(id);
          }
          link(n,{id},kind,'AMBIGUOUS');
        }
      }
    }
  }
  require('./clients').match(nodes,link);
  return {nodes,edges,reverse,ambiguities};
}

function inspect(id) {
  const data=readJson(require('./scan').report(id));
  const db=store(id);
  try { return build(data.revisions,db); } finally { db.close(); }
}
module.exports={facts,build,inspect,joinRoute};
