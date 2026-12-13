'use strict';

// A later argument is a potential consumer, never proof of execution order.
function trace(ast, changed, gaps) {
  if (!ast?.causal) {
    gaps.add('Java causal trace unavailable: missing AST');
    return [];
  }
  const files = new Set(changed);
  for (const {file} of ast.parseErrors || []) {
    if (files.delete(file)) gaps.add(file + ': causal trace skipped after parse error');
  }
  const groups = new Map();
  for (const event of ast.causal) {
    if (!files.has(event.file)) continue;
    const key = JSON.stringify([event.file,event.key,event.symbol]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(event);
  }
  const rows = [];
  for (const events of groups.values()) {
    for (const e of events) {
      if (!e.write) continue;
      const guards = [];
      if (e.sync) guards.push('synchronizedList');
      if (e.operator === 'concatMap') guards.push('concatMap');
      if (e.serial) guards.push('concurrency=1');
      rows.push({
        file:e.file, symbol:e.symbol, declaration:e.declaration,
        operator:e.operator, launch:e.launch, mutation:e.line,
        consumer:events.find(x=>!x.write && x.line>e.line)?.line ?? null,
        guards, concurrency:'UNKNOWN',
      });
    }
  }
  return rows;
}
module.exports = {trace};
