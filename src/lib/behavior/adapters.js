'use strict';
const kinds=['DATABASE','EVENT','HTTP','HTTP_RESPONSE','UI_VISIBILITY','USER_ACTION','CONFIGURATION','PRESENTATION'];
function policy(text){
  const entries=JSON.parse(text);
  if(!Array.isArray(entries)||entries.length>128)throw Error('Invalid observable adapter list');
  const seen=new Set();
  for(const item of entries){
    if(!item||Object.keys(item).sort().join()!=='kind,target'||!kinds.includes(item.kind)||typeof item.target!=='string'||
       !/^[\w.$]+#[\w$]+\([^()\r\n]*\)$/.test(item.target)||item.target.length>512||seen.has(item.target))throw Error('Invalid observable adapter');
    seen.add(item.target);
  }
  return entries;
}
function match(n,custom,fixture){
  const owner=n.owner||'',op=n.name||'';
  const exact=n.target&&custom.get(n.target);
  if(exact)return {kind:exact,binding:'RESOLVED'};
  if(fixture&&owner==='Record'&&op!=='opaque')return {kind:({store:'DATABASE',publish:'EVENT',enqueue:'SCHEDULE',send:'HTTP',enable:'USER_ACTION',configure:'CONFIGURATION',render:'UI_VISIBILITY'})[op],binding:'RESOLVED'};
  if(!n.target)return null;
  const resolved=kind=>({kind,binding:'RESOLVED'});
  if(/^(javax|jakarta)\.persistence\.EntityManager$|^org\.springframework\.data\./.test(owner)&&/^(persist|merge|save|saveAll|remove|delete|flush)$/.test(op))return resolved('DATABASE');
  if(/^org\.springframework\.(kafka|jms|context)\./.test(owner)&&/^(send|convertAndSend|publishEvent)$/.test(op))return resolved('EVENT');
  if(/^org\.springframework\.web\..*(RestTemplate|WebClient|RestClient)/.test(owner)&&/^(exchange|postForObject|getForObject|retrieve|execute)$/.test(op))return resolved('HTTP');
  if(/^org\.springframework\.http\.ResponseEntity/.test(owner))return resolved('HTTP_RESPONSE');
  if(/^(reactor\.core\.|java\.util\.concurrent\.)/.test(owner)&&/^(subscribe|join|block|then.*|runAsync|supplyAsync|onError.*)$/.test(op))return resolved('ASYNC');
  if(/^(javax\.swing\.|javafx\.|android\.view\.|arc\.scene\.)/.test(owner)){
    if(/^(show|hide|setVisible|setVisibility)$/.test(op))return resolved('UI_VISIBILITY');
    if(/^(setEnabled|setDisabled|setDisable)$/.test(op))return resolved('USER_ACTION');
    if(/^(setText|setTitle)$/.test(op))return resolved('PRESENTATION');
  }
  if(/^(showConfig|showConfigure|buildConfiguration|buildTable|showConfiguration)$/.test(op))return {kind:'CONFIGURATION',binding:'CANDIDATE'};
  return null;
}
module.exports={policy,match};
