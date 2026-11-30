'use strict';
// Prefix-routed MCP ticket research stage (trusted runtime).
// The model proposes focused keyword queries from the ticket evidence; the
// trusted harness queries configured MCP knowledge sources (Confluence spaces
// via ARW_KB_PREFIX_SPACES and/or multi-MCP sources in config/mcp.json),
// redacts secrets, and saves each fetched article as a quotable file under
// evidence/kb-<source>-<id>.md so requirements & spec rules can cite it.
const fs = require('node:fs');
const path = require('node:path');
const { ensureDir, envInt, writeFileAtomic, writeJsonAtomic, nowIso } = require('./util');
const { validateAgainst, outputSchema } = require('./schema');
const { runLooseJob } = require('./loose-job');
const { redactSecrets } = require('./guard');
const { McpClient } = require('./mcp-client');
const { loadMcpConfig, serverConfig, atlassianConfig, fillArgs, pageFrom, jsonToMarkdown, DEFAULT_TOOLS } = require('./ticket-mcp');
const { pageIdsIn } = require('./jira');
const prompts = require('./prompts');

const MAX_ARTICLE_CHARS = 30000;

function ticketPrefix(key) {
  const m = /^([A-Za-z][A-Za-z0-9]*)-/.exec(String(key || '').trim());
  return m ? m[1].toUpperCase() : '';
}

// Parse ARW_KB_PREFIX_SPACES="PAY:PAYMENTS|BILLING,AUTH:SEC,*:ENG"
function parsePrefixSpaces(raw) {
  const out = [];
  for (const part of String(raw || '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    const prefix = trimmed.slice(0, idx).trim().toUpperCase();
    const spaces = trimmed
      .slice(idx + 1)
      .split('|')
      .map((s) => s.trim())
      .filter((s) => /^[A-Za-z0-9_~-]+$/.test(s));
    if (prefix && spaces.length) out.push({ prefix, spaces });
  }
  return out;
}

function sanitizeCqlTerm(term) {
  return String(term || '')
    .replace(/["\\\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function safeSlug(s, maxLen = 40) {
  const clean = String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return clean || 'item';
}

// Resolve all configured MCP knowledge sources matching the ticket's prefix
// (exact prefix + '*' wildcard). Supports both quick .env space routing
// (ARW_KB_PREFIX_SPACES) and multi-server config/mcp.json research.sources[].
function resolveResearchSources(key, { mcpConfig = loadMcpConfig(), env = process.env } = {}) {
  const prefix = ticketPrefix(key);
  if (!prefix || !mcpConfig) return [];
  const sources = [];
  const seenNames = new Set();

  // 1. Quick .env mapping: ARW_KB_PREFIX_SPACES -> Confluence search via atlassian server.
  const atl = mcpConfig.atlassian ? atlassianConfig(mcpConfig) : null;
  if (atl && atl.tools && atl.tools.search) {
    const rules = parsePrefixSpaces(env.ARW_KB_PREFIX_SPACES || '');
    const spaces = new Set();
    for (const r of rules) {
      if (r.prefix === prefix || r.prefix === '*') {
        for (const sp of r.spaces) spaces.add(sp);
      }
    }
    for (const space of spaces) {
      const name = `confluence-${safeSlug(space, 24)}`;
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      const searchTool = atl.tools.search || DEFAULT_TOOLS.search;
      const pageTool = atl.tools.page || null;
      sources.push({
        name,
        serverName: 'atlassian',
        server: atl.server,
        description: `Confluence space ${space}`,
        tool: searchTool.name,
        args: { ...(searchTool.args || {}), query: `space = "${space}" and type = page and text ~ "{query}"`, cql: `space = "${space}" and type = page and text ~ "{query}"` },
        fetch_tool: pageTool ? pageTool.name : null,
        fetch_args: pageTool ? pageTool.args : null,
        space,
        kind: 'confluence',
      });
    }
  }

  // 2. Explicit multi-MCP research.sources[] in config/mcp.json.
  const configured = mcpConfig.research && Array.isArray(mcpConfig.research.sources) ? mcpConfig.research.sources : [];
  for (const src of configured) {
    if (!src || !src.name || !src.server || !src.tool) continue;
    const prefixes = Array.isArray(src.prefixes) && src.prefixes.length ? src.prefixes.map((p) => String(p).trim().toUpperCase()) : ['*'];
    if (!prefixes.includes(prefix) && !prefixes.includes('*')) continue;
    const srv = serverConfig(src.server, mcpConfig);
    if (!srv) continue;
    const name = safeSlug(src.name, 32);
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    sources.push({
      name,
      serverName: src.server,
      server: srv,
      description: src.description || `${src.server}:${src.tool}`,
      tool: src.tool,
      args: src.args || { query: '{query}' },
      fetch_tool: src.fetch_tool || null,
      fetch_args: src.fetch_args || null,
      max_pages: src.max_pages ? Number(src.max_pages) : null,
      kind: 'mcp',
    });
  }

  return sources;
}

function tryJson(text) {
  const t = String(text || '').trim();
  if (!/^[[{]/.test(t)) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

// Normalize arbitrary MCP search results into [{ id, title, text }].
function extractSearchHits(raw, sourceName) {
  const json = tryJson(raw);
  if (!json) {
    const ids = pageIdsIn(raw);
    if (ids.length) return ids.map((id) => ({ id, title: `page ${id}`, text: null }));
    const text = String(raw || '').trim();
    return text ? [{ id: '1', title: `${sourceName} result`, text }] : [];
  }
  const list = Array.isArray(json) ? json : json.results || json.pages || json.items || json.hits || [];
  if (!Array.isArray(list) || !list.length) {
    const body = jsonToMarkdown(json, 2).trim();
    return body ? [{ id: String(json.id || '1'), title: String(json.title || `${sourceName} result`), text: body }] : [];
  }
  const out = [];
  list.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const content = item.content && typeof item.content === 'object' ? item.content : item;
    const id = String(content.id || item.id || item.page_id || item.slug || idx + 1);
    const title = String(content.title || item.title || item.name || `result ${id}`);
    const inlineBody =
      (typeof content.body === 'string' && content.body) ||
      (typeof item.markdown === 'string' && item.markdown) ||
      (typeof item.text === 'string' && item.text) ||
      (typeof item.excerpt === 'string' && item.excerpt) ||
      (typeof item.snippet === 'string' && item.snippet) ||
      null;
    out.push({ id, title, text: inlineBody });
  });
  return out;
}

async function researchTicket({
  dir,
  key,
  ticketText,
  executor,
  models = {},
  log = () => {},
  mcpClientFactory = (server) => new McpClient(server, { timeoutMs: envInt('ARW_MCP_TIMEOUT_MS', 60000) }),
  mcpConfig = loadMcpConfig(),
  env = process.env,
}) {
  const mode = String(env.ARW_TICKET_RESEARCH || 'auto').toLowerCase();
  if (mode === 'off') {
    return { status: 'SKIPPED', reason: 'disabled (ARW_TICKET_RESEARCH=off)', queries: [], articles: [], errors: [] };
  }
  const sources = resolveResearchSources(key, { mcpConfig, env });
  if (!sources.length) {
    return { status: 'SKIPPED', reason: `no matching KB research sources for ${ticketPrefix(key) || key}`, queries: [], articles: [], errors: [] };
  }
  if (!executor) {
    return { status: 'SKIPPED', reason: 'no model executor available for query planning', queries: [], articles: [], errors: [] };
  }

  const workDir = ensureDir(path.join(dir, 'work'));
  const planRes = await runLooseJob({
    executor,
    label: 'research',
    workDir,
    cwd: workDir,
    model: models.requirements || models.analysis,
    effort: models.effort,
    log,
    outputSchema: outputSchema('research'),
    buildPrompt: (repair) => prompts.researchPrompt({ ticket: key, ticketText, sources, repair }),
    validate: (candidate) => {
      const errs = validateAgainst('research', candidate);
      if (errs.length) return errs;
      if (candidate.ticket !== key) return [`$.ticket: must be "${key}"`];
      const names = new Set(sources.map((s) => s.name));
      for (let i = 0; i < candidate.queries.length; i += 1) {
        const q = candidate.queries[i];
        if (q.source && !names.has(q.source)) errs.push(`$.queries[${i}].source: unknown source "${q.source}" (choose one of ${[...names].join(', ')} or omit)`);
      }
      return errs;
    },
  });
  if (!planRes.ok) {
    return {
      status: planRes.blocked ? 'ENVIRONMENT_BLOCKED' : 'EXECUTED_FAIL',
      reason: planRes.errors[0] || 'query planning failed',
      queries: [],
      articles: [],
      errors: planRes.errors.slice(0, 10),
    };
  }

  const queries = planRes.value.queries || [];
  const maxPages = Math.max(1, Number(env.ARW_RESEARCH_MAX_PAGES || 6));
  const evDir = ensureDir(path.join(dir, 'evidence'));
  // Remove stale kb-* artifacts from earlier research runs before saving fresh ones.
  for (const existing of fs.readdirSync(evDir).filter((n) => n.startsWith('kb-'))) {
    fs.rmSync(path.join(evDir, existing));
  }

  const clients = new Map();
  const articles = [];
  const seenKeys = new Set();
  const errors = [];
  const prefix = ticketPrefix(key);

  const getClient = async (src) => {
    if (clients.has(src.serverName)) return clients.get(src.serverName);
    const client = mcpClientFactory(src.server);
    await client.connect();
    clients.set(src.serverName, client);
    return client;
  };

  try {
    for (const q of queries) {
      if (articles.length >= maxPages) break;
      const targets = q.source ? sources.filter((s) => s.name === q.source) : sources;
      const cleanQuery = sanitizeCqlTerm(q.query);
      if (!cleanQuery) continue;
      for (const src of targets) {
        if (articles.length >= maxPages) break;
        let client;
        try {
          client = await getClient(src);
        } catch (err) {
          const msg = `mcp:${src.serverName} connect failed: ${err.message}`;
          errors.push(msg);
          log(`research: ${msg}`);
          continue;
        }
        let rawSearch;
        try {
          const args = fillArgs(src.args, { key, prefix, query: cleanQuery, space: src.space || '', cql: src.space ? `space = "${src.space}" and type = page and text ~ "${cleanQuery}"` : cleanQuery });
          rawSearch = await client.callTool(src.tool, args);
        } catch (err) {
          const msg = `mcp:${src.name} search("${cleanQuery}") failed: ${err.message}`;
          errors.push(msg);
          log(`research: ${msg}`);
          continue;
        }
        const hits = extractSearchHits(rawSearch, src.name);
        const perSourceCap = src.max_pages || maxPages;
        let sourceCount = articles.filter((a) => a.source === src.name).length;
        for (const hit of hits) {
          if (articles.length >= maxPages || sourceCount >= perSourceCap) break;
          const dedupKey = `${src.name}\0${hit.id}`;
          if (seenKeys.has(dedupKey)) continue;
          seenKeys.add(dedupKey);

          let title = hit.title;
          let body = hit.text || '';
          if (src.fetch_tool && hit.id) {
            try {
              const fetchArgs = fillArgs(src.fetch_args || { page_id: '{id}' }, { key, prefix, id: hit.id, query: cleanQuery, space: src.space || '' });
              const rawPage = await client.callTool(src.fetch_tool, fetchArgs);
              const parsed = pageFrom(hit.id, rawPage);
              title = parsed.title || title;
              body = parsed.text || body;
            } catch (err) {
              const msg = `mcp:${src.name} fetch(${hit.id}) failed: ${err.message}`;
              errors.push(msg);
              log(`research: ${msg}`);
              if (!body) continue;
            }
          }
          if (!String(body).trim()) continue;
          const fileName = `kb-${safeSlug(src.name, 24)}-${safeSlug(hit.id, 32)}.md`;
          const md = `# KB [${src.name}]: ${title}\n\n- source: ${src.description}\n- query: ${q.query}\n- rationale: ${q.rationale}\n\n${String(body).slice(0, MAX_ARTICLE_CHARS)}\n`;
          const redacted = redactSecrets(md);
          writeFileAtomic(path.join(evDir, fileName), redacted.text);
          articles.push({
            file: fileName,
            source: src.name,
            id: hit.id,
            title,
            query: q.query,
            bytes: Buffer.byteLength(redacted.text),
            redactions: redacted.redactions.reduce((n, r) => n + r.count, 0),
          });
          sourceCount += 1;
        }
      }
    }
  } finally {
    for (const client of clients.values()) {
      try {
        await client.close();
      } catch {
        /* best effort */
      }
    }
  }

  const record = {
    schema_version: '1.0',
    ticket: key,
    prefix,
    at: nowIso(),
    sources: sources.map((s) => ({ name: s.name, server: s.serverName, description: s.description })),
    queries,
    articles,
    errors,
  };
  writeJsonAtomic(path.join(dir, 'research.json'), record);
  return { status: 'EXECUTED_PASS', ...record };
}

module.exports = {
  ticketPrefix,
  parsePrefixSpaces,
  sanitizeCqlTerm,
  resolveResearchSources,
  extractSearchHits,
  researchTicket,
};
