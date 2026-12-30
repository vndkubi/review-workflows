'use strict';
// Read-only hints from pinned sources. Never add a review obligation or a graph edge.
const { indexPolyglot } = require('../lib/polyglot-index');
const { loadContext, staticEvidence } = require('../lib/freeze');
const git = require('../lib/git');
const fs = require('node:fs');

const formats = [
  ['React', /\.[jt]sx$/i, /<[bB]utton\s+[^<>]*?(?<=\s)onClick\s*=\s*\{\s*([A-Za-z_]\w*)\s*\}/g],
  ['Compose', /\.kt$/i, /\bButton\s*\(\s*onClick\s*=\s*\{\s*([A-Za-z_]\w*)\s*\(\s*\)\s*\}/g],
  ['SwiftUI', /\.swift$/i, /\bButton\s*\(\s*" *"\s*\)\s*\{\s*([A-Za-z_]\w*)\s*\(\s*\)\s*\}/g],
];
const format = path => formats.find(([, ext]) => ext.test(path));
const within = (method, line) => method.start <= line && line <= method.end;

function actions(path, source) {
  const [framework, , pattern] = format(path);
  const { text, methods, types } = indexPolyglot(path, source);
  const lines = text.split('\n');
  const found = [];
  for (const match of text.matchAll(pattern)) {
    const name = match[1];
    const handlers = methods.filter(m => m.name === name);
    if (handlers.length !== 1) continue;
    const handler = handlers[0];
    const event = text.slice(0, match.index).split('\n').length;
    if (within(handler, event)) continue;
    if (framework === 'React') {
      // The named callback must be local to the component that renders the button.
      if (!methods.some(m => /^[A-Z]/.test(m.name) && within(m, event) && within(m, handler.start))) continue;
    } else if (framework === 'Compose') {
      if (!/\bimport\s+androidx\.compose\./.test(text) ||
          !methods.some(m => within(m, event) && /@Composable\b/.test(lines.slice(Math.max(0, m.start - 2), m.start).join('\n')))) continue;
    } else {
      if (!handler.owner || !/\bimport\s+SwiftUI\b/.test(text)) continue;
      const view = types.filter(t => within(t, event)).at(-1);
      if (view?.name !== handler.owner || !view.supers.includes('View') ||
          !/\bvar\s+body\s*:\s*some\s+View\s*\{/.test(text.slice(view.open, match.index))) continue;
    }
    const component = framework === 'React' && match[0].startsWith('<Button');
    const entry = { framework, event, handler, component };
    if (framework === 'React') {
      const tag = text.slice(match.index).match(/^<[^<>]*>/)?.[0];
      // An additional prop can replace the callback. Avoid claiming a direct binding.
      const owner = line => methods.filter(m => within(m, line) && m !== handler)
        .sort((a, b) => b.start - a.start || a.end - b.end)[0];
      entry.uncertain = owner(event) !== owner(handler.start) || !tag || /\{\s*\.\.\./.test(tag) || tag.match(/\sonClick\s*=/g)?.length !== 1;
    }
    found.push(entry);
  }
  return found;
}

function screenPaths(impact, read) {
  const paths = [], files = new Map();
  const declarations = new Map();
  for (const c of impact.changed || []) {
    const key = JSON.stringify([c.path, c.symbol]);
    declarations.set(key, (declarations.get(key) || 0) + 1);
  }
  let skipped = 0;
  function entriesFor(path) {
    if (!files.has(path)) {
      if (files.size >= 12) return null;
      const source = read(path);
      files.set(path, source && source.length <= 150000 ? actions(path, source) : null);
    }
    return files.get(path);
  }
  for (const edge of impact.edges || []) {
    if (edge.repo || edge.level !== 1 || !format(edge.from?.path)) continue;
    const { path, symbol, line } = edge.from;
    if (edge.confidence !== 'resolved' || !Number.isSafeInteger(line) || line < 1 ||
        declarations.get(JSON.stringify([edge.to.path, edge.to.symbol])) !== 1) continue;
    const entries = entriesFor(path);
    if (!entries) { skipped++; continue; }
    for (const { framework, event, handler, component } of entries) {
      if (component) continue;
      const qualified = handler.owner ? handler.owner + '.' + handler.name : handler.name;
      if (qualified !== symbol || !within(handler, line)) continue;
      if (paths.length >= 30) { skipped++; break; }
      paths.push({ framework, path, event, handler: symbol, line, target: edge.to.symbol, file: edge.to.path });
    }
  }
  // A changed callback is itself a destination, even when it calls nothing.
  for (const { path, symbol, lines, kind } of impact.changed || []) {
    if (kind === 'deleted' || !format(path) || !symbol || !Array.isArray(lines) ||
        declarations.get(JSON.stringify([path, symbol])) !== 1) continue;
    const entries = entriesFor(path);
    if (!entries) { skipped++; continue; }
    for (const { framework, event, handler, component, uncertain } of entries) {
      if (uncertain || handler.start !== lines[0] || handler.end !== lines[1]) continue;
      if ((handler.owner ? handler.owner + '.' : '') + handler.name !== symbol) continue;
      if (paths.length >= 30) { skipped++; break; }
      paths.push({ framework, path, event, handler: symbol, line: handler.start, direct: true,
        ...(component ? { component: true } : {}) });
    }
  }
  return { paths, skipped };
}

function readScreenPaths(dir, snapshot) {
  const impact = snapshot?.impact;
  if (!impact || ![...(impact.changed || []), ...(impact.edges || []).map(e => e.from)]
    .some(x => format(x?.path) || /\.vue$/i.test(x?.path))) return null;
  try {
    const ctx = loadContext(dir);
    if (!ctx.inputs.some(i => i.id === 'static') || ctx.source.head_sha !== snapshot.head ||
        !fs.existsSync(ctx.source.checkout)) return { unavailable: true };
    const frozen = staticEvidence(dir, ctx);
    if (!frozen.impact || frozen.head !== snapshot.head) return { unavailable: true };
    const result = screenPaths(frozen.impact, path => git.showFile(ctx.source.checkout, frozen.head, path));
    return { ...result, context: ctx.context_id, head: frozen.head };
  } catch {
    return { unavailable: true };
  }
}

module.exports = { readScreenPaths, screenPaths };
