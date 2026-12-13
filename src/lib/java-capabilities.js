'use strict';

const git = require('./git');
const { redactSecrets } = require('./guard');

function features(env = process.env) {
  const flag = (key, fallback = false) => {
    const value = env[key] || (fallback ? 'on' : 'off');
    if (!['on', 'off'].includes(value)) throw new Error(key + ' expects on or off');
    return value === 'on';
  };
  const enabled = flag('ARW_JAVA_CAPABILITIES', true);
  const graph = flag('ARW_JAVA_SEMANTIC_GRAPH', enabled);
  const checks = flag('ARW_JAVA_BUSINESS_CHECKS', graph);
  if (checks && !graph) throw new Error('ARW_JAVA_BUSINESS_CHECKS requires ARW_JAVA_SEMANTIC_GRAPH=on');
  if (graph && !enabled) throw new Error('ARW_JAVA_SEMANTIC_GRAPH requires ARW_JAVA_CAPABILITIES=on');
  const ordering = flag('ARW_JAVA_ASYNC_ORDERING');
  const followup = flag('ARW_JAVA_REBUTTAL_FOLLOWUP');
  const causal = flag('ARW_JAVA_CAUSAL_TRACE');
  const writeFailure = flag('ARW_JAVA_WRITE_FAILURE');
  if (writeFailure && !causal) throw new Error('Java write failure checks require ARW_JAVA_CAUSAL_TRACE=on');
  if ((ordering || followup || causal) && !checks) throw new Error('Java ordering, causal trace and follow-up require ARW_JAVA_BUSINESS_CHECKS=on');
  const level = env.ARW_JAVA_ANALYSIS_LEVEL || (enabled ? 'diff' : 'legacy');
  const context = flag('ARW_JAVA_SEMANTIC_CONTEXT', checks && level === 'diff');
  if (!require('./java-analysis').levels.includes(level)) throw new Error('Invalid ARW_JAVA_ANALYSIS_LEVEL');
  if (level !== 'legacy' && !enabled) throw new Error('Java analysis requires ARW_JAVA_CAPABILITIES=on');
  if (context && (!checks || level === 'legacy')) throw new Error('Java semantic context requires business checks and non-legacy analysis');
  if ((env.ARW_HYPOTHESIS_REVIEW==='on' || env.ARW_FEEDBACK_HINTS==='on') && !context) throw Error('Hypotheses and hints require Java semantic context');
  return { enabled, graph, checks, ordering, followup, causal, writeFailure, level, context };
}

const groups = {
  http: 'Path ApplicationPath GET POST PUT DELETE PATCH HEAD OPTIONS WebServlet RestController Controller RequestMapping GetMapping PutMapping PostMapping DeleteMapping PatchMapping',
  injection: 'Inject EJB Autowired Resource Named Qualifier ApplicationScoped RequestScoped Produces Bean Service Component',
  ejb: 'Stateless Singleton Stateful Local Remote',
  event: 'Observes ObservesAsync EventListener TransactionalEventListener',
  transaction: 'Transactional TransactionAttribute TransactionManagement',
  messaging: 'MessageDriven JMSDestinationDefinition JmsListener KafkaListener RabbitListener',
  schedule: 'Schedule Schedules Timeout Scheduled',
  persistence: 'Entity Id Version PersistenceContext PersistenceUnit NamedQuery NamedQueries Query Repository',
  security: 'RolesAllowed PreAuthorize Secured PermitAll DenyAll DeclareRoles',
  interceptor: 'Interceptors AroundInvoke Interceptor InterceptorBinding Aspect Before After Around',
  concurrency: 'Lock Asynchronous Async AccessTimeout',
};
const kinds = new Map(Object.entries(groups).flatMap(([kind, names]) => names.split(' ').map(n => [n, kind])));
const methods = {
  fire: 'event', fireAsync: 'event', publishEvent: 'event', send: 'messaging', sendEmail: 'messaging',
  commit: 'transaction', rollback: 'transaction', setAutoCommit: 'transaction', registerSynchronization: 'transaction',
  save: 'persistence', merge: 'persistence', persist: 'persistence', createNamedQuery: 'persistence', executeUpdate: 'persistence',
  execute: 'concurrency', submit: 'concurrency', lock: 'concurrency', unlock: 'concurrency', schedule: 'schedule', scheduleAtFixedRate: 'schedule',
};
const descriptorPath = /(?:^|\/)(?:web|beans|ejb-jar|persistence)\.xml$|(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?)$/;
const tags = {
  'servlet-class': 'http', 'url-pattern': 'http', 'ejb-class': 'ejb', 'ejb-ref-name': 'injection',
  'trans-attribute': 'transaction', 'transaction-type': 'transaction', 'message-driven': 'messaging',
  'interceptor-class': 'interceptor', 'role-name': 'security', 'persistence-unit': 'persistence',
  'beans': 'injection', 'jndi-name': 'injection', 'destination-type': 'messaging', 'activation-config-property-value': 'messaging',
};
function descriptor(file, text) {
  // Lexical hints only. No XML parser, external entity expansion or build evaluation.
  if (/<!\s*(DOCTYPE|ENTITY)\b|<\w+:include\b/i.test(text)) return { facts: [], gap: file + ': external declarations unsupported' };
  const facts = [];
  const clean = text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, m => m.replace(/[^\n]/g, ' '));
  const build = /(?:pom\.xml|\.gradle(?:\.kts)?)$/.test(file);
  clean.split(/\r?\n/).forEach((line, i) => {
    if (build) {
      if (/^\s*(\/\/|\/\*|\*)/.test(line)) return;
      for (const m of line.matchAll(/\b(?:org\.springframework|jakarta|javax)\.[\w.-]+/g))
        facts.push({ file, line: i + 1, kind: 'dependency', name: m[0], source: 'build' });
    } else for (const m of line.matchAll(/<(?:[\w-]+:)?([\w-]+)\b[^>]*>\s*([\w.$/*:-]*)/g)) {
      if (Object.hasOwn(tags, m[1])) facts.push({ file, line: i + 1, kind: tags[m[1]], name: m[1], value: m[2].slice(0, 160), source: 'xml' });
    }
  });
  return { facts };
}

function annotationKind(name) {
  if (!/^(?:(?:jakarta|javax)\.(?:ws\.rs|servlet\.annotation|ejb|inject|annotation|enterprise|transaction|persistence|interceptor|jms)\.|org\.springframework\.|org\.aspectj\.lang\.annotation\.)/.test(name)) return null;
  return kinds.get(name.split('.').pop());
}

function analyze({ cwd, base, head, changed, ast, env = process.env, scoped = false, parsed = [] }) {
  const flags = features(env);
  if (!flags.enabled || !changed.some(p => p.endsWith('.java') || descriptorPath.test(p))) return null;
  const facts = [], gaps = new Set(), modules = new Map();
  const tree = git.treeEntries(cwd, head);
  const configs = [...tree.keys()].filter(f => descriptorPath.test(f) && !/[\r\n]/.test(f));
  const roots = new Set(configs.filter(f => /pom\.xml|\.gradle(?:\.kts)?$/.test(f)).map(f => f.slice(0, f.lastIndexOf('/') + 1)));
  function add(f) {
    let root = f.file.slice(0, f.file.lastIndexOf('/') + 1);
    while (root && !roots.has(root)) root = root.slice(0, root.lastIndexOf('/', root.length - 2) + 1);
    const key = root || '.';
    if (!modules.has(key)) modules.set(key, { path: key, frameworks: new Set(), capabilities: new Set() });
    const mod = modules.get(key);
    const fw = f.name.startsWith('jakarta.') ? 'jakarta-ee' : f.name.startsWith('javax.') ? 'java-ee' : f.name.startsWith('org.springframework.') ? 'spring' : null;
    if (fw) mod.frameworks.add(fw);
    mod.capabilities.add(f.kind);
    facts.push({ ...f, module: key });
  }
  if (!ast) gaps.add('javac unavailable or disabled; structural analysis only');
  if (scoped) gaps.add('scoped javac index; sources outside scope may contain additional consumers');
  const invalid = new Set((ast?.parseErrors || []).map(e => e.file));
  for (const file of invalid) gaps.add(file + ': parse error');
  for (const name of ast?.ambiguous || []) if (name) gaps.add(name + ': ambiguous type');
  const unresolved = new Map();
  for (const f of ast?.facts || []) {
    if (invalid.has(f.file)) continue;
    const kind = f.source === 'annotation' ? annotationKind(f.name) : f.source === 'constructor' ? 'injection' : methods[f.name];
    if (kind) add({ ...f, kind, args: f.args ? redactSecrets(f.args).text : '' });
    else if (kinds.has(f.name) && changed.includes(f.file)) {
      const key = f.file + ': unresolved annotation ' + f.name;
      if (!unresolved.has(key)) unresolved.set(key, []);
      unresolved.get(key).push(f.line);
    }
  }
  for (const [key, lines] of unresolved) gaps.add(key + ' at lines ' + lines.join(','));
  const files = configs.filter(f => {
    if (tree.get(f).bytes <= 1024 * 1024) return true;
    gaps.add(f + ': large descriptor skipped');
    return false;
  });
  for (const [file, text] of git.readBlobs(cwd, head, files)) {
    const d = descriptor(file, text);
    if (d.gap) gaps.add(d.gap);
    d.facts.forEach(add);
  }
  for (const file of changed.filter(f => f.endsWith('.java'))) add({ file, line: 1, name: 'Java', kind: 'java', source: 'file' });
  const graph = flags.graph ? require('./java-semantic').connect(facts, ast, changed) : null;
  for (const gap of graph?.gaps || []) gaps.add(gap);
  const scope = graph?.scope || new Set(changed);
  const activeModules = new Set(facts.filter(f => scope.has(f.file)).map(f => f.module));
  const relevant = facts.filter(f => scope.has(f.file) || (['xml','build'].includes(f.source) && activeModules.has(f.module)));
  const causal = flags.causal ? require('./java-causal').trace(ast, changed, gaps) : null;
  let semantic;
  if (flags.level !== 'legacy') {
    const analysis=ast?.analysis;
    const report={version:1,level:flags.level,gaps:[...(analysis?.gaps||[])],selected:[],changes:[]};
    if (!analysis) report.gaps.push('Java semantic analysis unavailable');
    else {
      const {select,diff}=require('./java-diff');
      report.metrics={facts:analysis.facts.length,edges:analysis.edges.length,methods:analysis.summaries.length};
      report.selected=select(analysis,parsed,changed);
      if(flags.level==='diff') {
        try {
          const result=diff({cwd,base,head,ast,env});
          report.changes=result.changes;
          if(result.previous)Object.defineProperty(analysis,'previous',{value:result.previous,configurable:true});
          report.gaps.push(...result.gaps);
        } catch(e) { report.gaps.push('Java semantic diff unavailable: '+e.message); }
      }
    }
    if (flags.context && flags.causal && causal) {
      // Legacy hints may identify an operator lexically. In semantic mode a
      // guard must also have a matching compiler binding at the call site.
      for (const hint of causal) {
        const calls=(analysis?.facts||[]).filter(f=>f.kind==='CALL'&&f.file===hint.file&&f.operation===hint.operator&&f.line<=hint.launch&&f.end>=hint.launch);
        hint.guards=calls.length===1?calls[0].guards:[];
        hint.binding=calls.length===1&&calls[0].owner==='reactor.core.publisher.Flux'?calls[0].resolution:'UNRESOLVED';
      }
    }
    semantic={...report,context:flags.context};
  }
  return {
    ...(semantic ? {semantic} : {}),
    ...(causal ? { causal } : {}),
    modules: [...modules.values()].map(m => ({path:m.path, frameworks:[...m.frameworks].sort(), capabilities:[...m.capabilities].sort()})),
    facts: relevant, gaps: [...gaps], edges: graph?.edges || [],
    ...(flags.ordering ? {ordering: require('./java-business').ordering(parsed)} : {}),
    checks: flags.checks ? require('./java-business').questions({ facts: relevant, edges: graph.edges, changed, parsed }) : [],
  };
}
function render(data, paths) {
  const lines = ['## Java execution evidence (static hints, verify before reporting)'];
  const scope = new Set(paths);
  for (const check of data.checks) lines.push('- ' + check.id + ' ' + check.files.join(', '));
  for (const e of data.edges) {
    scope.add(e.from.file);
    scope.add(e.to.file);
    // The ordinary javac caller index already supplies direct call sites.
    if (e.kind === 'static-call') continue;
    lines.push('- ' + e.confidence + ' ' + e.kind + ' ' + e.from.file + ':' + e.from.line + ' ' + e.from.symbol + ' -> ' + e.to.file + ':' + e.to.line + ' ' + e.to.symbol + (e.phase ? ' phase=' + e.phase : ''));
  }
  for (const f of data.facts) if (f.kind !== 'java' && (scope.has(f.file) || f.source === 'xml')) lines.push(`- ${f.file}:${f.line} ${f.kind} ${f.name} ${f.args || f.value || ''}`.trimEnd());
  for (const gap of data.gaps) lines.push('- Coverage gap: ' + gap);
  return '\n' + lines.join('\n') + '\n';
}
function settings(env = process.env) {
  // Freeze effective values so omitted defaults and explicit equivalents match.
  const f = features(env);
  const toggle = value => value ? 'on' : 'off';
  return {
    ...require('./hypotheses').settings(env),
    ARW_JAVA_ANALYSIS_LEVEL: f.level,
    ARW_JAVA_CAPABILITIES: toggle(f.enabled),
    ARW_JAVA_SEMANTIC_GRAPH: toggle(f.graph),
    ARW_JAVA_BUSINESS_CHECKS: toggle(f.checks),
    ARW_JAVA_SEMANTIC_CONTEXT: toggle(f.context),
    ARW_JAVA_ASYNC_ORDERING: toggle(f.ordering),
    ARW_JAVA_REBUTTAL_FOLLOWUP: toggle(f.followup),
    ARW_JAVA_CAUSAL_TRACE: toggle(f.causal),
    ARW_JAVA_WRITE_FAILURE: toggle(f.writeFailure),
  };
}
module.exports = { features, settings, descriptor, analyze, annotationKind, render };
