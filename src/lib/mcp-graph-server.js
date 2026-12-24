'use strict';
// Local read-only MCP stdio server (A4) giving codex workers sub-millisecond
// UTF-8 code reads, diff hunk lookups, caller/callee queries, flow traces,
// and capped scoped grep without spawning Windows PowerShell processes.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const compaction = require('./mcp-compaction');

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const semanticTool={
  name:'arw_semantic_get',description:'Read frozen Java facts by id, file or symbol. Follow next_cursor. Omitted records are unknown.',
  annotations:READ_ONLY_ANNOTATIONS,inputSchema:{type:'object',additionalProperties:false,
    properties:{id:{type:'string'},file:{type:'string'},symbol:{type:'string'},cursor:{type:'string'}}}
};
const evidenceTools=['get','neighbors','path','gaps'].map(action=>({
  name:'arw_evidence_'+action,description:'Read frozen evidence by id. For paged results repeat with next_cursor as cursor.',
  annotations:READ_ONLY_ANNOTATIONS,inputSchema:{type:'object',properties:{id:{type:'string'},cursor:{type:'string'}}}
}));
const graphTools=['symbol','callers','callees','flow','impact','path','data','effects','gaps'].map(action=>({
  name:'arw_graph_'+action,description:'Read '+action+' from this frozen PR only. Start with symbol to obtain IDs. Execution unknown.',
  annotations:READ_ONLY_ANNOTATIONS,inputSchema:{type:'object',properties:{query:{type:'string'},symbol:{type:'string'},to:{type:'string'},direction:{type:'string'},from:{type:'string'},depth:{type:'integer'},resolution:{type:'string'},offset:{type:'integer'},cursor:{type:'string'}}}
}));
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
    name: 'arw_read_batch',
    description: 'Read 1-4 independent numbered UTF-8 source line ranges from the frozen checkout revision in one round trip (max 150 lines / 16 KiB per item, 32 KiB total response).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requests'],
      properties: {
        requests: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path', 'start', 'end'],
            properties: {
              path: { type: 'string', minLength: 1, description: 'Repository-relative path with forward slashes.' },
              start: { type: 'integer', minimum: 1, description: '1-based start line (inclusive).' },
              end: { type: 'integer', minimum: 1, description: '1-based end line (inclusive).' },
              revision: { type: 'string', enum: ['head', 'base'], default: 'head', description: 'head (default) or base.' },
            },
          },
        },
      },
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
    description: 'Fast read-only git grep at head_sha inside the checkout with optional surrounding context lines (capped at 40 hits).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Exact text (or ERE pattern when regex=true) to search.' },
        path_prefix: { type: 'string', description: 'Optional repo-relative directory/file filter.' },
        regex: { type: 'boolean', description: 'Use extended regex instead of fixed-string search.' },
        context_lines: { type: 'integer', description: 'Number of context lines before/after each match (0-5, default 0).' },
        max_hits: { type: 'integer', description: 'Max matching lines (default 25, max 40).' },
      },
      required: ['pattern'],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'arw_list_files',
    description: 'List tracked files at head_sha filtered by optional directory prefix or substring/glob pattern (max 100 paths).',
    inputSchema: {
      type: 'object',
      properties: {
        path_prefix: { type: 'string', description: 'Optional repo-relative directory prefix (empty = whole repository).' },
        pattern: { type: 'string', description: 'Optional filename substring or simple * wildcard filter.' },
        max_hits: { type: 'integer', description: 'Max paths to return (default 50, max 100).' },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'arw_schema_facts',
    description: 'Query frozen DB/Liquibase/SQL/Prisma constraints and implicit repo specs (nullability, exception mappers, owner fields) from static.json.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Table, entity, column, or exception substring (empty returns overview).' },
        max_hits: { type: 'integer', description: 'Max facts to return (default 20, max 40).' },
      },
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

const MAX_READ_LINES = 150;
const MAX_READ_ITEM_BYTES = 16384;
const MAX_BATCH_ITEMS = 4;
const MAX_BATCH_RESPONSE_BYTES = 32768;
const MAX_BATCH_ID_BYTES = 1024;
const BATCH_ITEM_KEYS = new Set(['path', 'start', 'end', 'revision']);

function formatReadRange(rel, revLabel, lines, s, e) {
  const width = String(e).length;
  const body = lines.slice(s - 1, e).map((l, idx) => `${String(s + idx).padStart(width)}| ${l}`).join('\n');
  return `${rel} (${revLabel}) lines ${s}-${e} of ${lines.length}:\n${body}`;
}

function readRangeCore({
  path: rawPath,
  revision,
  start,
  end,
  content,
  maxLines = MAX_READ_LINES,
  maxBytes = MAX_READ_ITEM_BYTES,
  strictRange = false,
} = {}) {
  const err = (code, extra = {}) => ({
    status: 'ERROR',
    text: '',
    start: null,
    end: null,
    total_lines: null,
    next_start: null,
    error: code,
    ...extra,
  });
  const rel = safeRelPath(rawPath);
  if (!rel) return err('INVALID_PATH');
  if (revision !== undefined && revision !== 'head' && revision !== 'base') return err('INVALID_REVISION');
  const revLabel = revision === 'base' ? 'base' : 'head';
  if (strictRange && (!Number.isInteger(start) || start < 1 || !Number.isInteger(end) || end < 1 || end < start)) {
    return err('INVALID_RANGE');
  }
  if (content == null) return err('FILE_NOT_FOUND');

  const lines = String(content).replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const total = lines.length;
  if (strictRange && start > total) {
    return err('OUT_OF_RANGE', { total_lines: total });
  }
  const reqStart = Number.isInteger(start) ? start : 1;
  const actualStart = Math.max(1, Math.min(total, reqStart));
  const reqEnd = Number.isInteger(end) ? end : actualStart + 40;
  const targetEnd = Math.max(actualStart, Math.min(total, reqEnd));
  const capEnd = Math.min(targetEnd, actualStart + maxLines - 1);

  let actualEnd = capEnd;
  let text = formatReadRange(rel, revLabel, lines, actualStart, capEnd);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    const first = formatReadRange(rel, revLabel, lines, actualStart, actualStart);
    if (Buffer.byteLength(first, 'utf8') > maxBytes) {
      return err('LINE_TOO_LARGE', { start: actualStart, end: actualStart, total_lines: total });
    }
    let lo = actualStart;
    let hi = capEnd - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const cand = formatReadRange(rel, revLabel, lines, actualStart, mid);
      if (Buffer.byteLength(cand, 'utf8') <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    actualEnd = lo;
    text = formatReadRange(rel, revLabel, lines, actualStart, actualEnd);
  }

  const truncated = actualEnd < targetEnd;
  return {
    status: truncated ? 'TRUNCATED' : 'OK',
    text,
    start: actualStart,
    end: actualEnd,
    total_lines: total,
    next_start: truncated ? actualEnd + 1 : null,
    error: null,
    rel,
    revLabel,
    lines,
    targetEnd,
  };
}

function readRange(opts) {
  const { status, text, start, end, total_lines, next_start, error } = readRangeCore(opts);
  return { status, text, start, end, total_lines, next_start, error };
}

function createHandler(manifest, totals = {}) {
  const semanticLookup=manifest?.semantic_json && require('./semantic-index').reader(manifest.semantic_digest,manifest.semantic_index);
  const mode = manifest?.mcp_compaction || 'off';
  const history=require('./reviewer-study').enabled(manifest?.reviewer_study,'B7.5')?new Map():null;
  // Record the formatted range actually sent after all batch/byte limits.
  function remember(text) {
    const m=/^(.+) \((head|base)\) lines (\d+)-(\d+) of \d+:\n/.exec(text);
    if(!m) return;
    const key=m[2]+':'+m[1];
    const spans=history.get(key)||[];
    spans.push([+m[3],+m[4]]);
    history.set(key,spans);
  }
  const checkout = manifest && manifest.checkout ? String(manifest.checkout) : '';
  const headSha = manifest && manifest.head_sha ? String(manifest.head_sha) : 'HEAD';
  const baseSha = manifest && manifest.base_sha ? String(manifest.base_sha) : headSha;
  let staticCache;
  let flowCache;
  let patchCache;
  let diffIndex;
  let treeFilesCache;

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
  const getTreeFiles = () => {
    if (treeFilesCache !== undefined) return treeFilesCache;
    if (!checkout) { treeFilesCache = []; return treeFilesCache; }
    try {
      const raw = execFileSync('git', ['-C', checkout, 'ls-tree', '-r', '--name-only', headSha], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      treeFilesCache = raw.replace(/\r\n/g, '\n').split('\n').filter(Boolean);
    } catch {
      treeFilesCache = [];
    }
    return treeFilesCache;
  };

  const gitShow = (sha, rel) => {
    if (!checkout) return null;
    try {
      const raw = execFileSync('git', ['-C', checkout, 'show', `${sha}:${rel}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      return require('./payment-data').redactPayment(raw).text;
    } catch {
      return null;
    }
  };

  const verifiedDiffs = new Map();
  function allowedDiff(text) {
    if (!text) return true;
    if (verifiedDiffs.has(text)) return verifiedDiffs.get(text);
    const files = require('./patch').parsePatch(text);
    const payment = require('./payment-data');
    const ok = files.length === 1 && !payment.redactPayment(text).redactions.length &&
      payment.allowDiff(files[0], {code(file, rev) {
        if (!safeRelPath(file)) return null;
        const sha = rev === 'base' ? manifest.base_sha : manifest.head_sha;
        return sha ? gitShow(sha,file)?.replace(/\r\n/g,'\n').split('\n') : null;
      }});
    verifiedDiffs.set(text,ok);
    return ok;
  }

  function callTool(name, args = {}, ctx = {}) {
    if(history && name==='arw_read_history') {
      const file=safeRelPath(args.path),{start,end,revision='head'}=args;
      if(!file||!['head','base'].includes(revision)||!Number.isSafeInteger(start)||start<1||
         !Number.isSafeInteger(end)||end<start||end>=Number.MAX_SAFE_INTEGER) return {error:'Invalid range'};
      const spans=history.get(revision+':'+file)||[],read=[],missing=[];
      let next=start;
      for(const [a,b] of spans.slice().sort((x,y)=>x[0]-y[0])) {
        if(b<next||a>end) continue;
        if(a>next) missing.push([next,a-1]);
        const lo=Math.max(next,a),hi=Math.min(end,b);
        if(read.length&&read.at(-1)[1]+1===lo) read.at(-1)[1]=hi;
        else read.push([lo,hi]);
        next=hi+1;
      }
      if(next<=end) missing.push([next,end]);
      return {text:JSON.stringify({read,missing})};
    }
    if(manifest.reviewer_callers && name==='arw_check_caller_notes')
      return require('./reviewer-semantics').checkNotes(manifest.reviewer_callers,args,history && manifest.note_binding);
    if(manifest.reviewer_records && require('./reviewer-records').toolsFor(manifest.reviewer_records).some(t=>t.name===name))
      return require('./reviewer-records').handle(manifest.reviewer_records,name,args);
    if(manifest.reviewer_diffs && name==='arw_diff_batch') {
      const diffs=require('./reviewer-diffs');
      diffIndex ||= diffs.index(getPatch());
      if (Array.isArray(args.items) && args.items.length <= 4 &&
          args.items.some(item => !allowedDiff(diffIndex.get(item?.path)))) return {error:'[REDACTED:payment]'};
      return diffs.batch(diffIndex,args.items,ctx.id,safeRelPath);
    }
    if (manifest.reviewer_checkpoints && name === 'arw_checkpoint')
      return { text: 'Relayed for separate host validation. Return the entire final packet.' };
    if (manifest.semantic_json && name===semanticTool.name) {
      try {
        const {id,file,symbol,cursor}=args;
        const filters=[id,file,symbol].filter(x=>x!==undefined);
        if (filters.length!==1 || typeof filters[0]!=='string' || !filters[0]) throw Error('Choose one id, file or symbol');
        const raw=fs.readFileSync(manifest.semantic_json,'utf8');
        const facts=semanticLookup(raw,{id,file,symbol});
        if (!facts.length) throw Error('Unknown semantic reference');
        const key=JSON.stringify([name,manifest.semantic_digest,id,file,symbol]);
        return {text:require('./graph/page').page({revision:manifest.head_sha,facts},key,cursor)};
      } catch(e) { return {error:e.message}; }
    }
    if(manifest.evidence_graph_json&&evidenceTools.some(t=>t.name===name)){
      try{
        const raw=require('node:fs').readFileSync(manifest.evidence_graph_json,'utf8');
        if(require('./util').sha256(raw)!==manifest.evidence_graph_digest)throw Error('Evidence digest mismatch');
        const g=JSON.parse(raw);
        if(!g||g.revision!==manifest.head_sha)throw Error('Invalid evidence snapshot');
        const data=require('./evidence-graph').select(g,name.slice('arw_evidence_'.length),args.id);
        const result={revision:g.revision,...(Array.isArray(data)?{gaps:data}:data)};
        return {text:require('./graph/page').page(result,JSON.stringify([name,args.id]),args.cursor)};
      }catch(e){return {error:e.message};}
    }
    if(graphTools.some(t=>t.name===name)) {
      try {
        const result=require('./graph/query').query(getFlows().graph_v4,name.slice('arw_graph_'.length),{...args,limit:20});
        const {cursor,...params}=args;
        return {text:require('./graph/page').page(result,JSON.stringify([name,params,result.revision]),cursor)};
      } catch(e) { return {error:e.message}; }
    }
    if (name === 'arw_read_lines') {
      const rel = safeRelPath(args.path);
      if (!rel) return { error: `Invalid repository-relative path: ${JSON.stringify(args.path)}` };
      if (args.revision !== undefined && args.revision !== 'head' && args.revision !== 'base') {
        return { error: `Invalid revision: ${JSON.stringify(args.revision)}` };
      }
      const revLabel = args.revision === 'base' ? 'base' : 'head';
      const rev = revLabel === 'base' ? baseSha : headSha;
      const content = gitShow(rev, rel);
      if (content == null) return { error: `File not found at ${revLabel}: ${rel}` };
      const r = readRangeCore({
        path: rel,
        revision: revLabel,
        start: args.start,
        end: args.end,
        content,
        strictRange: false,
      });
      if (r.status === 'ERROR') return { error: `Line exceeds ${MAX_READ_ITEM_BYTES}-byte limit at ${rel}:${r.start || 1}` };
      if(history) ctx.delivered.push(r.text);
      return { text: r.text };
    }

    if (name === 'arw_read_batch') {
      const readCompact = mode === 'read' || mode === 'both';
      let compactNs = 0n;
      const runCompact = (rawText) => {
        if (!readCompact) return { format: 'original', text: rawText, reason: 'disabled' };
        const t0 = process.hrtime.bigint();
        const res = compaction.transform('arw_read_lines', rawText, mode, false);
        compactNs += process.hrtime.bigint() - t0;
        return res;
      };
      const recordBatchError = (msg) => {
        if (readCompact) {
          compaction.record(
            totals,
            'arw_read_batch',
            msg,
            { format: 'original', text: msg, reason: 'error' },
            compactNs,
          );
        }
        return { error: msg, compactionHandled: true };
      };
      if (
        !args ||
        typeof args !== 'object' ||
        Array.isArray(args) ||
        !Object.keys(args).every((k) => k === 'requests') ||
        !Array.isArray(args.requests) ||
        args.requests.length < 1 ||
        args.requests.length > MAX_BATCH_ITEMS
      ) {
        return recordBatchError('Invalid arw_read_batch arguments: expected { requests: [1..4 items] }');
      }

      const prechecked = args.requests.map((req) => {
        if (!req || typeof req !== 'object' || Array.isArray(req) || !Object.keys(req).every((k) => BATCH_ITEM_KEYS.has(k))) {
          return { error: 'INVALID_REQUEST' };
        }
        const rel = safeRelPath(req.path);
        if (!rel) return { error: 'INVALID_PATH' };
        if (req.revision !== undefined && req.revision !== 'head' && req.revision !== 'base') {
          return { error: 'INVALID_REVISION' };
        }
        if (!Number.isInteger(req.start) || req.start < 1 || !Number.isInteger(req.end) || req.end < 1 || req.end < req.start) {
          return { error: 'INVALID_RANGE' };
        }
        return { rel, revLabel: req.revision === 'base' ? 'base' : 'head', start: req.start, end: req.end };
      });

      const wireResults = prechecked.map((p, idx) =>
        p.error
          ? { index: idx, status: 'ERROR', error: p.error }
          : { index: idx, status: 'TRUNCATED', text: '', next_start: Math.max(9999999, p.start) },
      );
      const rawResults = wireResults.map((r) => ({ ...r }));

      const rpcBytes = (resArr) => Buffer.byteLength(
        JSON.stringify({
          jsonrpc: '2.0',
          id: ctx.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ results: resArr }) }] },
        }),
        'utf8',
      );
      if (rpcBytes(wireResults) > MAX_BATCH_RESPONSE_BYTES) {
        return recordBatchError(`Batch response envelope exceeds ${MAX_BATCH_RESPONSE_BYTES}-byte budget`);
      }

      let anyCompacted = false;
      let fallbackReason = null;

      for (let i = 0; i < prechecked.length; i++) {
        const p = prechecked[i];
        if (p.error) continue;
        const sha = p.revLabel === 'base' ? baseSha : headSha;
        const content = gitShow(sha, p.rel);
        const rr = readRangeCore({
          path: p.rel,
          revision: p.revLabel,
          start: p.start,
          end: p.end,
          content,
          strictRange: true,
        });
        if (rr.status === 'ERROR') {
          const errObj = { index: i, status: 'ERROR', error: rr.error };
          wireResults[i] = errObj;
          rawResults[i] = errObj;
          continue;
        }

        const buildItem = (endLine) => {
          const rawText = formatReadRange(rr.rel, rr.revLabel, rr.lines, rr.start, endLine);
          const trunc = endLine < rr.targetEnd;
          const c = runCompact(rawText);
          const meta = { index: i, status: trunc ? 'TRUNCATED' : 'OK', ...(trunc ? { next_start: endLine + 1 } : {}) };
          return {
            wire: { ...meta, text: c.text },
            raw: { ...meta, text: rawText },
            compacted: c.format !== 'original',
            reason: c.reason,
          };
        };

        const full = buildItem(rr.end);
        wireResults[i] = full.wire;
        if (rpcBytes(wireResults) <= MAX_BATCH_RESPONSE_BYTES) {
          rawResults[i] = full.raw;
          if (full.compacted) anyCompacted = true;
          else if (!fallbackReason && full.reason) fallbackReason = full.reason;
          continue;
        }

        // Binary search the largest complete-line range fitting the 32 KiB JSON-RPC envelope.
        let lo = rr.start - 1;
        if (rr.end > rr.start) {
          const firstRaw = buildItem(rr.start).raw;
          wireResults[i] = firstRaw;
          if (rpcBytes(wireResults) <= MAX_BATCH_RESPONSE_BYTES) {
            lo = rr.start;
            let hi = rr.end - 1;
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2);
              wireResults[i] = buildItem(mid).raw;
              if (rpcBytes(wireResults) <= MAX_BATCH_RESPONSE_BYTES) lo = mid;
              else hi = mid - 1;
            }
          }
        }

        let chosen = lo >= rr.start ? buildItem(lo) : null;
        if (readCompact) {
          const probeLimit = Math.min(rr.end - 1, Math.max(rr.start, lo) + 20);
          for (let e = Math.max(rr.start, lo + 1); e <= probeLimit; e++) {
            const cand = buildItem(e);
            wireResults[i] = cand.wire;
            if (rpcBytes(wireResults) <= MAX_BATCH_RESPONSE_BYTES) {
              chosen = cand;
            } else {
              wireResults[i] = cand.raw;
              if (rpcBytes(wireResults) > MAX_BATCH_RESPONSE_BYTES + 1024) break;
            }
          }
        }

        if (chosen) {
          wireResults[i] = chosen.wire;
          rawResults[i] = chosen.raw;
          if (chosen.compacted) anyCompacted = true;
          else if (!fallbackReason && chosen.reason) fallbackReason = chosen.reason;
        } else {
          // Verify whether line rr.start can ever fit in a standalone 1-item batch;
          // if double-JSON escaping makes even a single line > 32 KiB, return terminal LINE_TOO_LARGE
          // instead of an unprogressable zero-line TRUNCATED loop.
          const solo = buildItem(rr.start);
          const soloItem = { ...solo.wire, index: 0 };
          if (rpcBytes([soloItem]) > MAX_BATCH_RESPONSE_BYTES) {
            const errObj = { index: i, status: 'ERROR', error: 'LINE_TOO_LARGE' };
            wireResults[i] = errObj;
            rawResults[i] = errObj;
          } else {
            const zero = { index: i, status: 'TRUNCATED', text: '', next_start: rr.start };
            wireResults[i] = zero;
            rawResults[i] = zero;
            if (!fallbackReason) fallbackReason = 'empty';
          }
        }
      }

      if (rpcBytes(wireResults) > MAX_BATCH_RESPONSE_BYTES) {
        return recordBatchError(`Batch response exceeds ${MAX_BATCH_RESPONSE_BYTES}-byte budget`);
      }

      const wireJson = JSON.stringify({ results: wireResults });
      if(history) for(const row of rawResults) if(row.text) ctx.delivered.push(row.text);
      if (readCompact) {
        const rawJson = JSON.stringify({ results: rawResults });
        const reason = anyCompacted
          ? undefined
          : (fallbackReason || (wireResults.every((r) => r.status === 'ERROR') ? 'error' : 'empty'));
        compaction.record(
          totals,
          'arw_read_batch',
          rawJson,
          { format: anyCompacted ? 'numbered' : 'original', text: wireJson, reason },
          compactNs,
        );
      }
      return { text: wireJson, compactionHandled: true };
    }

    if (name === 'arw_diff_hunk') {
      const rel = safeRelPath(args.path);
      if (!rel) return { error: `Invalid repository-relative path: ${JSON.stringify(args.path)}` };
      const patch = getPatch();
      if (!patch) return { text: '(no diff patch available)' };
      diffIndex ||= require('./reviewer-diffs').index(patch);
      const hit = diffIndex.get(rel);
      if (hit === null) return {error:'Ambiguous diff. Record a coverage gap.'};
      if (!hit) return { text: `(no diff hunks for ${rel})` };
      if (!allowedDiff(hit)) return {error:'[REDACTED:payment]'};
      return { text: clampBytes(hit, 16384) };
    }

    if (name === 'arw_find_callers') {
      const q = String(args.symbol || '').trim().toLowerCase();
      if (!q) return { error: 'symbol is required' };
      const cap = Math.max(1, Math.min(40, Number.isInteger(args.max_hits) ? args.max_hits : 25));
      const impact = getStatic().impact || {};
      const edges = Array.isArray(impact.edges) ? impact.edges : [];
      const tiers = impact.tiers ? Object.entries(impact.tiers).map(([k, v]) => `${k}:${v}`).join(', ') : 'unknown';
      const covHeader = `[graph coverage: engine=${impact.engine || 'structural'}, tiers=${tiers}, truncated=${Boolean(impact.truncated)}${impact.coverage?.gaps?.length?', partial='+[...new Set(impact.coverage.gaps.map(g=>g.reason))].join(','):''}]`;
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
      if (!matches.length) {
        return {
          text: `${covHeader}\nWARNING: 0 static callers matching "${args.symbol}" in static.json. Absence of static graph edges NEVER proves dead or unreachable code (dynamic dispatch, DI/reflection, Spring/XML/config wiring, or external callers may still invoke it). Verify with arw_scoped_grep or arw_list_files before claiming unreachable.`,
        };
      }
      return { text: clampBytes(`${covHeader}\n${matches.join('\n')}`, 14000) };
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
            lines.push(`  chain: ${require('./graph/program').steps(fl,(n) => `${n.symbol || n.path}@${n.path}:${n.line}`)}`);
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
      const ctx = Number.isInteger(args.context_lines) ? Math.max(0, Math.min(5, args.context_lines)) : 0;
      let scope = null;
      if (args.path_prefix) {
        scope = safeRelPath(args.path_prefix);
        if (!scope) return { error: `Invalid path_prefix: ${JSON.stringify(args.path_prefix)}` };
      }
      const gitArgs = ['-C', checkout, 'grep', '-n', '-I', args.regex ? '-E' : '-F', ...(ctx > 0 ? [`-C${ctx}`] : []), '--', pattern, headSha];
      if (scope) gitArgs.push('--', scope);
      let out = '', tagged = '';
      try {
        const options = { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] };
        // NUL delimiters disambiguate paths such as module-42-test. With
        // context, retain Git's original distinction between hits and context.
        tagged = execFileSync('git', [...gitArgs.slice(0,3), '-z', ...gitArgs.slice(3)], options);
        out = ctx ? execFileSync('git', gitArgs, options) : tagged.replace(/\0/g, ':');
      } catch (err) {
        if (err && err.status === 1) return { text: '(no matches)' };
        return { error: `git grep failed: ${(err && err.stderr) || err.message}` };
      }
      const prefix = `${headSha}:`;
      const lineCap = ctx > 0 ? Math.min(250, cap * (ctx * 2 + 2)) : cap;
      const hitLines = out.replace(/\r\n/g, '\n').split('\n').filter(Boolean).slice(0, lineCap).map((l) => (l.startsWith(prefix) ? l.slice(prefix.length) : l));
      // Git returns only matching rows. Verify each against the filtered
      // whole file, including context rows, before returning any of them.
      const taggedRows = tagged.replace(/\r\n/g, '\n').split('\n').filter(Boolean);
      let lastPath, lines;
      for (const [i,row] of hitLines.entries()) {
        const entry = taggedRows[i];
        if (row === '--' && entry === '--') continue;
        const [key, n, body] = (entry || '').split('\0');
        const file = key.startsWith(prefix) && key.slice(prefix.length);
        const rel = file && safeRelPath(file);
        if (!rel || rel !== file || !/^[1-9]\d*$/.test(n) ||
            (row !== rel+':'+n+':'+body && row !== rel+'-'+n+'-'+body)) {
          return { error: 'Cannot verify grep source. Record a coverage gap.' };
        }
        if (lastPath !== rel) {
          lastPath = rel;
          lines = gitShow(headSha, rel)?.replace(/\r\n/g, '\n').split('\n');
        }
        if (!lines || lines[Number(n)-1] !== body) return {error:'[REDACTED:payment]'};
      }
      return { text: clampBytes(hitLines.join('\n') || '(no matches)', 12288) };
    }

    if (name === 'arw_list_files') {
      const cap = Math.max(1, Math.min(100, Number.isInteger(args.max_hits) ? args.max_hits : 50));
      let scope = '';
      if (args.path_prefix) {
        scope = safeRelPath(args.path_prefix);
        if (!scope) return { error: `Invalid path_prefix: ${JSON.stringify(args.path_prefix)}` };
      }
      const files = getTreeFiles();
      let filtered = scope ? files.filter((f) => f === scope || f.startsWith(`${scope}/`)) : files;
      const pat = String(args.pattern || '').trim();
      if (pat) {
        if (pat.includes('*')) {
          const re = new RegExp(pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'), 'i');
          filtered = filtered.filter((f) => re.test(f));
        } else {
          const low = pat.toLowerCase();
          filtered = filtered.filter((f) => f.toLowerCase().includes(low));
        }
      }
      const total = filtered.length;
      const shown = filtered.slice(0, cap);
      if (!shown.length) return { text: `(no files matching prefix="${scope || '*'}" pattern="${pat || '*'}")` };
      const header = `Files (${shown.length} of ${total} matching):`;
      return { text: clampBytes(`${header}\n${shown.join('\n')}`, 12288) };
    }

    if (name === 'arw_schema_facts') {
      const q = String(args.query || '').trim().toLowerCase();
      const cap = Math.max(1, Math.min(40, Number.isInteger(args.max_hits) ? args.max_hits : 20));
      const st = getStatic();
      const lines = [];
      const db = st.db_schema;
      if (db && !db.skipped && Array.isArray(db.constraints)) {
        const matched = q
          ? db.constraints.filter((c) => `${c.table} ${(c.columns || []).join(' ')} ${c.kind} ${c.path}`.toLowerCase().includes(q))
          : db.constraints;
        for (const c of matched.slice(0, cap)) {
          lines.push(`[DB ${c.kind.toUpperCase()}] ${c.table}(${(c.columns || []).join(', ')}) @ ${c.path}:${c.line}${c.ref_table ? ` -> ${c.ref_table}` : ''}`);
        }
      }
      const spec = st.implicit_spec;
      if (spec && !spec.skipped) {
        const ng = spec.negative_guardrails || {};
        if (ng.currency && ng.currency.single_currency_repo && (!q || 'currency'.includes(q))) {
          lines.push(`[IMPLICIT] Single-currency repo (0 currency fields across ${ng.currency.domain_files_scanned} domain files)`);
        }
        for (const e of (ng.entities_without_owner || []).slice(0, 5)) {
          if (!q || `${e.entity} ${e.path}`.toLowerCase().includes(q)) {
            lines.push(`[IMPLICIT] Entity ${e.entity} (${e.path}) has NO owner/user field`);
          }
        }
        for (const m of (ng.exception_mappers || []).slice(0, 6)) {
          if (!q || `${m.path} ${m.detail || ''} exception`.toLowerCase().includes(q)) {
            lines.push(`[EXCEPTION_MAPPER] ${m.path}:${m.line} — ${m.detail || ''}`);
          }
        }
      }
      if (!lines.length) return { text: `(no schema/implicit facts matching "${args.query || ''}")` };
      return { text: clampBytes(lines.slice(0, cap).join('\n'), 12288) };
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
      return { jsonrpc: '2.0', id, result: { tools: [...TOOLS,
        ...(history?[{name:'arw_read_history',annotations:READ_ONLY_ANNOTATIONS,
          description:'Check ranges delivered by read_lines/read_batch in this worker. Missing ranges may extend past EOF. History does not prove coverage.',
          inputSchema:{type:'object',additionalProperties:false,required:['path','start','end'],properties:{
            path:{type:'string'},revision:{type:'string',enum:['base','head']},start:{type:'integer',minimum:1},end:{type:'integer',minimum:1}}}}]:[]),
        ...(manifest.reviewer_callers?[{...require('./reviewer-semantics').tool,annotations:READ_ONLY_ANNOTATIONS}]:[]),
        ...(manifest.reviewer_diffs?[{...require('./reviewer-diffs').tool,annotations:READ_ONLY_ANNOTATIONS}]:[]),
        ...(manifest.reviewer_checkpoints?[require('./reviewer-checkpoints').tool]:[]),
        ...(manifest.reviewer_records?require('./reviewer-records').toolsFor(manifest.reviewer_records):[]),
        ...(manifest.semantic_json?[semanticTool]:[]),...(getFlows().graph_v4?graphTools:[]),...(manifest.evidence_graph_json?evidenceTools:[])] } };
    }
    if (method === 'tools/call') {
      const name = params && params.name;
      if (['arw_read_batch','arw_diff_batch'].includes(name) && id !== undefined && Buffer.byteLength(JSON.stringify(id), 'utf8') > MAX_BATCH_ID_BYTES) {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `Request id exceeds ${MAX_BATCH_ID_BYTES}-byte limit for ${name}` },
        };
      }
      const payment = require('./payment-data');
      const delivered = [];
      const out = payment.restricted() ? null : callTool(name, (params && params.arguments) || {}, { id, delivered });
      // Batch responses can carry offsets, lengths and digests of the source.
      // Do not ship stale metadata or a partial JSON document after masking.
      if (!out || (out.error || out.text || '').includes('[REDACTED:payment]') ||
          payment.redactPayment(out.error || out.text).redactions.length) {
        return { jsonrpc: '2.0', id, result: {
          content: [{ type: 'text', text: '[REDACTED:payment] Source unavailable. Record a coverage gap.' }],
          isError: true,
        } };
      }
      for (const text of delivered) remember(text);
      if (mode !== 'off' && !out.compactionHandled && (name === 'arw_read_lines' || name === 'arw_scoped_grep')) {
        const start = process.hrtime.bigint();
        const original = out.error || out.text;
        const result = compaction.transform(name, original, mode, Boolean(out.error),Boolean(history));
        compaction.record(totals, name, original, result, process.hrtime.bigint() - start);
        if (!out.error) out.text = result.text;
      }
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
  const totals = {};
  const handle = createHandler(manifest, totals);
  process.once('exit', () => {
    if (Object.keys(totals).length) {
      try { fs.writeSync(2, '[MCP_COMPACTION] '+JSON.stringify(totals)+'\n'); } catch { /* closed pipe */ }
    }
  });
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

module.exports = { TOOLS, READ_ONLY_ANNOTATIONS, safeRelPath, readRange, createHandler, startStdioServer };
