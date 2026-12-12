'use strict';

// Supplement the normal caller index. Container dispatch remains a hypothesis,
// even for a unique implementation: deployment choices can change it.
const leaf = s => String(s || '').split('.').pop();
const point = f => ({ file:f.file, line:f.line, symbol:[f.owner, f.method].filter(Boolean).join('.') || f.name });
function append(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}
function connect(facts, ast, changed) {
  const types = ast?.types || new Map();
  const invalid = new Set((ast?.parseErrors || []).map(e=>e.file));
  const assignments = new Map(), injections = new Map(), observers = new Map(), aliases = new Map();
  const all = [], errors = [], pending = [], publishers = [];
  const spring = new Map(), destinations = new Map();
  const issue = (f, reason) => errors.push({ file:f.file, message:f.file + ':' + f.line + ' ' + reason });
  const add = (kind, from, to, confidence, extra = {}) => all.push({ kind, from:point(from), to:point(to), confidence, ...extra });
  for (const [owner, t] of types) {
    if (!owner || invalid.has(t.file) || ast?.ambiguous?.has(owner)) continue;
    const target = { ...t, owner };
    append(aliases, leaf(owner), owner);
    const seen = new Set(), queue = [owner];
    while (queue.length) {
      const type = queue.pop();
      if (seen.has(type)) continue;
      seen.add(type);
      append(assignments, type, target);
      queue.push(...(types.get(type)?.supers || []));
    }
  }
  const byType = type => assignments.get(type) || (!type.includes('.') ? (aliases.get(type) || []).flatMap(t => assignments.get(t) || []) : []);
  for (const f of facts) {
    const n = leaf(f.name);
    if (f.source === 'constructor') {
      for (const t of byType(f.type)) if (t.file !== f.file) add('constructor', f, t, 'CANDIDATE');
    }
    if (f.source === 'annotation' && ['Inject','Autowired','EJB','Resource'].includes(n) && f.variable) {
      append(injections, f.owner + '#' + f.variable, f);
      if (/^(jakarta|javax)\.enterprise\.event\.Event$/.test(f.type)) continue;
      const targets = byType(f.type || '');
      if (targets.length !== 1) issue(f, 'injection targets=' + targets.length + ' for ' + f.type);
      for (const t of targets) add('injection', f, t, 'CANDIDATE');
    }
    if (f.kind === 'event' && (n === 'Observes' || n === 'ObservesAsync')) append(observers, n + '#' + f.type, f);
    if (f.source === 'invocation' && ['fire','fireAsync'].includes(n)) pending.push(f);
    if (f.source === 'xml' && ['servlet-class','ejb-class','interceptor-class'].includes(f.name) && f.value) {
      const target = types.get(f.value);
      if (target) add('descriptor', f, { ...target, owner:f.value }, 'CANDIDATE');
      else issue(f, 'unresolved descriptor class ' + f.value);
    }
    if (n === 'EventListener' || n === 'TransactionalEventListener') append(spring, f.type, f);
    if (n === 'JmsListener' || n === 'KafkaListener') {
      const destination = /(?:destination|topics)\s*=\s*"([\w./:-]+)"/.exec(f.args || '');
      if (destination) append(destinations, destination[1], f);
      else issue(f, 'dynamic listener destination');
    }
    if (n === 'MessageDriven') issue(f, 'check activation configuration and deployment destination');
    if (f.source === 'invocation' && (n === 'send' || n === 'publishEvent')) publishers.push(f);
  }
  for (const f of publishers) {
    const event = f.name === 'publishEvent';
    const targets = f.args && (event ? spring : destinations).get(f.args);
    if (!targets?.length) { issue(f, event ? 'Spring event target requires type verification' : 'message destination not statically verified'); continue; }
    for (const target of targets) add(event ? 'spring-event' : 'messaging',f,target,'CANDIDATE');
  }
  for (const call of pending) {
    const keys = injections.get(call.owner + '#' + call.receiver) || [];
    const fields = keys.filter(f => /^(jakarta|javax)\.enterprise\.event\.Event$/.test(f.type));
    if (fields.length !== 1 || !fields[0].param) { issue(call, 'unknown event receiver'); continue; }
    const bus = fields[0], async = call.name === 'fireAsync';
    const candidates = observers.get((async ? 'ObservesAsync' : 'Observes') + '#' + bus.param) || [];
    let count = 0;
    for (const obs of candidates) {
      if (obs.name.split('.')[0] !== bus.type.split('.')[0]) continue;
      const qualifiers = f => (f.annotations || '').split(/\s+/).filter(s => s && !/\.(Inject|Observes|ObservesAsync)$/.test(s));
      if (qualifiers(bus).length || qualifiers(obs).length) {
        issue(call, 'event qualifier requires verification');
        continue;
      }
      if (!bus.param.includes('.') && bus.owner.split('.').slice(0,-1).join('.') !== obs.owner.split('.').slice(0,-1).join('.')) {
        issue(call, 'unqualified event type across packages');
        continue;
      }
      const phase = async ? 'ASYNC' : (obs.args || '').match(/\b(IN_PROGRESS|AFTER_SUCCESS|BEFORE_COMPLETION|AFTER_COMPLETION|AFTER_FAILURE)\b/)?.[1] || 'IN_PROGRESS';
      add('event', call, obs, 'CANDIDATE', { phase, event_type:bus.param, injection:point(bus) });
      count++;
    }
    if (!count) issue(call, 'no proven observer for ' + bus.param);
  }
  for (const [key, calls] of ast?.calls || []) {
    const split = key.lastIndexOf(':');
    const file = key.slice(0,split), line = Number(key.slice(split+1));
    for (const c of calls) {
      const target = types.get(c.owner);
      if (!target || ast.ambiguous?.has(c.owner) || target.file === file || invalid.has(file) || invalid.has(target.file)) continue;
      add('static-call', {file,line,method:c.in}, {...target,owner:c.owner,method:c.name}, 'RESOLVED');
    }
  }
  // Keep the neighbourhood of the change; no new caller obligations.
  const adjacency = new Map();
  for (const e of all) {
    append(adjacency, e.from.file, e);
    append(adjacency, e.to.file, e);
  }
  const scope = new Set(changed), edges = new Set();
  let frontier = [...scope];
  for (let i = 0; i < 3 && frontier.length; i++) {
    const next = [];
    for (const file of frontier) for (const edge of adjacency.get(file) || []) {
      edges.add(edge);
      for (const other of [edge.from.file,edge.to.file]) {
        if (!scope.has(other)) { scope.add(other); next.push(other); }
      }
    }
    frontier = next;
  }
  const gaps = new Set(errors.filter(e => scope.has(e.file)).map(e => e.message));
  if (frontier.some(file => adjacency.get(file)?.some(e => !edges.has(e)))) gaps.add('Java graph beyond three file hops not expanded');
  return { edges:[...edges], gaps:[...gaps], scope };
}
module.exports = { connect };
