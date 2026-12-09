'use strict';
// Local read-only MCP stdio server (A4) giving codex workers sub-millisecond
// UTF-8 code reads, diff hunk lookups, caller/callee queries, flow traces,
// and capped scoped grep without spawning Windows PowerShell processes.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const TOOLS = [
  {
    name: 'arw_read_lines',
    description: 'Read numbered UTF-8 source lines from the frozen checkout revision (max 150 lines per call).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository-relative path with forward slashes.' },
        start: { type: 'integer', description: '1-based start line (inclusive).' },
        end: { type: 'integer', description: '1-based end line (inclusive).' },
        revision: { type: 'string', enum: ['head', 'base'], description: 'head (default) or base.' },
      },
      required: ['path', 'start', 'end'],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'arw_diff_hunk',
    description: 'Return the unified diff hunks for one repository-relative file from the frozen patch.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository-relative file path.' },
      },
      required: ['path'],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'arw_find_callers',
    description: 'Look up pre-computed static call sites of a symbol or file from static.json.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Method/class symbol name or file path substring.' },
        max_hits: { type: 'integer', description: 'Max edges to return (default 25, max 40).' },
      },
      required: ['symbol'],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'arw_find_callees',
    description: 'Look up pre-computed Callee Contract Cards matching a symbol or file path.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Callee symbol, class, or path substring.' },
        max_hits: { type: 'integer', description: 'Max cards to return (default 10, max 20).' },
      },
      required: ['query'],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'arw_flow_trace',
    description: 'Look up execution flow spines, entity siblings, and global guards from flow-graph.json.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Route, symbol, entity, or file path substring (empty lists summary).' },
      },
      required: ['query'],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'arw_scoped_grep',
    description: 'Fast read-only fixed-string git grep at head_sha inside the checkout (capped at 40 hits).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Exact text (or ERE pattern when regex=true) to search.' },
        path_prefix: { type: 'string', description: 'Optional repo-relative directory/file filter.' },
        regex: { type: 'boolean', description: 'Use extended regex instead of fixed-string search.' },
        max_hits: { type: 'integer', description: 'Max matching lines (default 25, max 40).' },
      },
      required: ['pattern'],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

function safeRelPath(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return null;
  const segs = cleaned.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return null;
  return segs.join('/');
}

function readJsonSafe(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function clampBytes(text, limit = 16000) {
  const s = String(text || '');
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}\n... (truncated at ${limit} chars)`;
}

function createHandler(manifest) {
  const checkout = manifest && manifest.checkout ? String(manifest.checkout) : '';
  const headSha = manifest && manifest.head_sha ? String(manifest.head_sha) : 'HEAD';
  const baseSha = manifest && manifest.base_sha ? String(manifest.base_sha) : headSha;
  let staticCache;
  let flowCache;
  let patchCache;

  const getStatic = () => {
    if (staticCache === undefined) staticCache = readJsonSafe(manifest && manifest.static_json) || {};
    return staticCache;
  };
  const getFlows = () => {
    if (flowCache === undefined) flowCache = readJsonSafe(manifest && manifest.flow_graph_json) || {};
    return flowCache;
  };
  const getPatch = () => {
    if (patchCache === undefined) {
      patchCache = (manifest && manifest.patch_file && fs.existsSync(manifest.patch_file))
        ? fs.readFileSync(manifest.patch_file, 'utf8')
        : '';
    }
    return patchCache;
  };

  const gitShow = (sha, rel) => {
    if (!checkout) return null;
    try {
      return execFileSync('git', ['-C', checkout, 'show', `${sha}:${rel}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return null;
    }
  };

  function callTool(name, args = {}) {
    if (name === 'arw_read_lines') {
      const rel = safeRelPath(args.path);
      if (!rel) return { error: `Invalid repository-relative path: ${JSON.stringify(args.path)}` };
      const rev = args.revision === 'base' ? baseSha : headSha;
      const content = gitShow(rev, rel);
      if (content == null) return { error: `File not found at ${args.revision === 'base' ? 'base' : 'head'}: ${rel}` };
      const lines = content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
      const start = Math.max(1, Math.min(lines.length, Number.isInteger(args.start) ? args.start : 1));
      const reqEnd = Number.isInteger(args.end) ? args.end : start + 40;
      const end = Math.max(start, Math.min(lines.length, Math.min(start + 149, reqEnd)));
      const width = String(end).length;
      const body = lines.slice(start - 1, end).map((l, idx) => `${String(start + idx).padStart(width)}| ${l}`).join('\n');
      return { text: clampBytes(`${rel} (${args.revision === 'base' ? 'base' : 'head'}) lines ${start}-${end} of ${lines.length}:\n${body}`, 16384) };
    }

    if (name === 'arw_diff_hunk') {
      const rel = safeRelPath(args.path);
      if (!rel) return { error: `Invalid repository-relative path: ${JSON.stringify(args.path)}` };
      const patch = getPatch();
      if (!patch) return { text: '(no diff patch available)' };
      const sections = patch.split(/^diff --git /m).slice(1);
      const hit = sections.find((sec) => {
        const firstLine = sec.split('\n', 1)[0] || '';
        return firstLine.includes(` b/${rel}`) || firstLine.includes(` a/${rel}`);
      });
      if (!hit) return { text: `(no diff hunks for ${rel})` };
      return { text: clampBytes(`diff --git ${hit}`, 16384) };
    }

    if (name === 'arw_find_callers') {
      const q = String(args.symbol || '').trim().toLowerCase();
      if (!q) return { error: 'symbol is required' };
      const cap = Math.max(1, Math.min(40, Number.isInteger(args.max_hits) ? args.max_hits : 25));
      const edges = (getStatic().impact && Array.isArray(getStatic().impact.edges)) ? getStatic().impact.edges : [];
      const matches = [];
      for (const e of edges) {
        const toSym = String((e.to && e.to.symbol) || '').toLowerCase();
        const toPath = String((e.to && e.to.path) || '').toLowerCase();
        const fromSym = String((e.from && e.from.symbol) || '').toLowerCase();
        if (!toSym.includes(q) && !toPath.includes(q) && !fromSym.includes(q)) continue;
        matches.push(
          `[L${e.level || 1} ${e.confidence || 'resolved'}${e.via ? ` via ${e.via}` : ''}] ${(e.from && e.from.path) || '?'}:${(e.from && e.from.line) || 0} (${(e.from && e.from.symbol) || '?'}) -> ${(e.to && e.to.symbol) || '?'} (${(e.to && e.to.path) || '?'})${e.note ? ` — ${e.note}` : ''}`,
        );
        if (matches.length >= cap) break;
      }
      return { text: matches.length ? matches.join('\n') : `(no callers matching "${args.symbol}" in static.json)` };
    }

    if (name === 'arw_find_callees') {
      const q = String(args.query || '').trim().toLowerCase();
      if (!q) return { error: 'query is required' };
      const cap = Math.max(1, Math.min(20, Number.isInteger(args.max_hits) ? args.max_hits : 10));
      const cards = (getStatic().callees && Array.isArray(getStatic().callees.cards)) ? getStatic().callees.cards : [];
      const hits = cards
        .filter((c) => c && (`${c.symbol || ''} ${c.location || ''} ${c.signature || ''}`).toLowerCase().includes(q))
        .slice(0, cap);
      if (!hits.length) return { text: `(no callee cards matching "${args.query}")` };
      return {
        text: clampBytes(
          hits.map((c) => `${c.symbol || '?'} (${c.location || '?'}): ${c.signature || ''} | traits=${JSON.stringify(c.traits || {})}${c.body ? `\n${c.body}` : ''}`).join('\n---\n'),
          14000,
        ),
      };
    }

    if (name === 'arw_flow_trace') {
      const q = String(args.query || '').trim().toLowerCase();
      const fg = getFlows();
      const all = [...(fg.flows || []), ...(fg.witness_flows || [])];
      const guards = fg.global_guards || [];
      const matching = q
        ? all.filter((fl) => JSON.stringify(fl).toLowerCase().includes(q))
        : all;
      const lines = [];
      if (guards.length) {
        lines.push(`Global guards (${guards.length}):`);
        for (const g of guards.slice(0, 8)) lines.push(`- ${g.framework}:${g.kind} ${g.route_prefix || ''} @ ${g.path}:${g.line || 1}`);
      }
      if (!matching.length) {
        lines.push(`(no flow spines matching "${args.query || ''}"; total flows=${all.length})`);
      } else {
        for (const fl of matching.slice(0, 4)) {
          lines.push(`Flow ${fl.id}: entrypoint=${fl.entrypoint ? `${fl.entrypoint.label} (${fl.entrypoint.path}:${fl.entrypoint.line})` : 'none'}`);
          if (Array.isArray(fl.chain) && fl.chain.length) {
            lines.push(`  chain: ${fl.chain.map((n) => `${n.symbol || n.path}@${n.path}:${n.line}`).join(' -> ')}`);
          }
          if (Array.isArray(fl.sinks) && fl.sinks.length) {
            lines.push(`  sinks: ${fl.sinks.map((s) => `${s.kind}:${s.symbol}@${s.path}:${s.line}${s.in_tx ? ' [in_tx]' : ''}${s.outbox_guarded ? ' [outbox]' : ''}`).join('; ')}`);
          }
          if (Array.isArray(fl.entity_siblings) && fl.entity_siblings.length) {
            lines.push(`  entity_siblings: ${fl.entity_siblings.map((e) => `${e.entity}:${e.symbol}@${e.path}:${e.line}`).join('; ')}`);
          }
        }
      }
      return { text: clampBytes(lines.join('\n'), 12288) };
    }

    if (name === 'arw_scoped_grep') {
      const pattern = String(args.pattern || '');
      if (!pattern || pattern.length > 200) return { error: 'pattern is required (<= 200 chars)' };
      if (!checkout) return { error: 'no checkout configured' };
      const cap = Math.max(1, Math.min(40, Number.isInteger(args.max_hits) ? args.max_hits : 25));
      let scope = null;
      if (args.path_prefix) {
        scope = safeRelPath(args.path_prefix);
        if (!scope) return { error: `Invalid path_prefix: ${JSON.stringify(args.path_prefix)}` };
      }
      const gitArgs = ['-C', checkout, 'grep', '-n', '-I', args.regex ? '-E' : '-F', '--', pattern, headSha];
      if (scope) gitArgs.push('--', scope);
      let out = '';
      try {
        out = execFileSync('git', gitArgs, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        if (err && err.status === 1) return { text: '(no matches)' };
        return { error: `git grep failed: ${(err && err.stderr) || err.message}` };
      }
      const prefix = `${headSha}:`;
      const hitLines = out.replace(/\r\n/g, '\n').split('\n').filter(Boolean).slice(0, cap).map((l) => (l.startsWith(prefix) ? l.slice(prefix.length) : l));
      return { text: clampBytes(hitLines.join('\n') || '(no matches)', 8192) };
    }

    return { error: `Unknown tool: ${name}` };
  }

  return function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'arw-graph-mcp', version: '1.0.0' },
        },
      };
    }
    if (method === 'notifications/initialized') return null;
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }
    if (method === 'tools/call') {
      const name = params && params.name;
      const out = callTool(name, (params && params.arguments) || {});
      if (out.error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: out.error }], isError: true } };
      }
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: out.text }] } };
    }
    if (id !== undefined) {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
    return null;
  };
}

function startStdioServer(manifestPath) {
  const manifest = readJsonSafe(manifestPath) || {};
  const handle = createHandler(manifest);
  const send = (obj) => {
    if (obj) process.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    while (true) {
      if (/^Content-Length:\s*(\d+)/i.test(buf)) {
        const m = /^Content-Length:\s*(\d+)\r?\n\r?\n/i.exec(buf);
        if (!m) break;
        const len = Number(m[1]);
        const headLen = m[0].length;
        if (Buffer.byteLength(buf.slice(headLen), 'utf8') < len) break;
        const body = buf.slice(headLen, headLen + len);
        buf = buf.slice(headLen + len);
        try {
          send(handle(JSON.parse(body)));
        } catch {
          /* ignore malformed frame */
        }
        continue;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        send(handle(JSON.parse(line)));
      } catch {
        /* ignore malformed line */
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

if (require.main === module) {
  startStdioServer(process.argv[2]);
}

module.exports = { TOOLS, READ_ONLY_ANNOTATIONS, safeRelPath, createHandler, startStdioServer };
