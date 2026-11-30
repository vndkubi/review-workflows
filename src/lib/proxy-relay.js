'use strict';
// Opt-in loopback-only HTTP CONNECT failover relay for LLM API calls
// (ARW_PROXY_ROUTES="http://corp-proxy:8080,DIRECT").
// TLS remains strictly end-to-end: the relay never terminates TLS or inspects
// plaintext, only tunnels bytes across healthy routes to allowlisted provider
// hosts. Bound exclusively to 127.0.0.1 and wired ONLY into codex/copilot
// worker launches — never into repro or untrusted PR execution environments.
const http = require('node:http');
const net = require('node:net');

const DEFAULT_ALLOW_HOSTS = [
  'api.openai.com',
  'chatgpt.com',
  'auth.openai.com',
  'api.githubcopilot.com',
  'api.github.com',
  'github.com',
  '*.openai.azure.com',
];

function parseRoutes(raw) {
  const routes = [];
  for (const part of String(raw || '').split(',')) {
    const t = part.trim();
    if (!t) continue;
    if (/^direct$/i.test(t)) {
      routes.push({ kind: 'direct', raw: 'DIRECT' });
      continue;
    }
    try {
      const u = new URL(t);
      if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) continue;
      const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
      const auth = u.username || u.password ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}` : null;
      routes.push({ kind: 'proxy', host: u.hostname, port, auth, raw: `${u.protocol}//${u.hostname}:${port}` });
    } catch {
      /* ignore malformed route entry */
    }
  }
  return routes;
}

function buildAllowHosts(env = process.env, extraHosts = []) {
  const hosts = [...DEFAULT_ALLOW_HOSTS, ...extraHosts];
  for (const key of ['OPENAI_BASE_URL', 'AZURE_OPENAI_ENDPOINT']) {
    if (!env[key]) continue;
    try {
      const u = new URL(env[key]);
      if (u.hostname) hosts.push(u.hostname.toLowerCase());
    } catch {
      /* ignore */
    }
  }
  if (env.ARW_PROXY_ALLOW_HOSTS) {
    for (const h of String(env.ARW_PROXY_ALLOW_HOSTS).split(',')) {
      const clean = h.trim().toLowerCase();
      if (clean) hosts.push(clean);
    }
  }
  return [...new Set(hosts.map((h) => h.toLowerCase()))];
}

function isHostAllowed(hostname, allowHosts) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  for (const pattern of allowHosts) {
    if (pattern === host) return true;
    if (pattern.startsWith('*.') && host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1) return true;
  }
  return false;
}

function parseAuthority(authority) {
  const s = String(authority || '').trim();
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(s) || /^([^:\s]+):(\d+)$/.exec(s);
  if (!m) return null;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: m[1], port };
}

function dialDirect(targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: targetHost, port: targetPort });
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      sock.setTimeout(0);
      if (err) {
        sock.destroy();
        reject(err);
      } else {
        resolve({ socket: sock, extra: Buffer.alloc(0) });
      }
    };
    sock.setTimeout(timeoutMs, () => done(new Error(`direct connect timeout (${timeoutMs} ms)`)));
    sock.once('connect', () => done(null));
    sock.once('error', (err) => done(err));
  });
}

function dialViaProxy(route, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: route.host, port: route.port });
    let settled = false;
    let buf = Buffer.alloc(0);
    const done = (err, extra = Buffer.alloc(0)) => {
      if (settled) return;
      settled = true;
      sock.setTimeout(0);
      sock.removeListener('data', onData);
      if (err) {
        sock.destroy();
        reject(err);
      } else {
        resolve({ socket: sock, extra });
      }
    };
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (buf.length > 16384) done(new Error('upstream proxy header too large'));
        return;
      }
      const header = buf.slice(0, idx).toString('latin1');
      const rest = buf.slice(idx + 4);
      const firstLine = header.split('\r\n')[0] || '';
      if (/^HTTP\/1\.[01]\s+200\b/.test(firstLine)) done(null, rest);
      else done(new Error(`upstream proxy rejected CONNECT: ${firstLine}`));
    };
    sock.setTimeout(timeoutMs, () => done(new Error(`proxy connect timeout (${timeoutMs} ms)`)));
    sock.once('connect', () => {
      const lines = [`CONNECT ${targetHost}:${targetPort} HTTP/1.1`, `Host: ${targetHost}:${targetPort}`];
      if (route.auth) lines.push(`Proxy-Authorization: ${route.auth}`);
      lines.push('', '');
      sock.write(lines.join('\r\n'));
    });
    sock.on('data', onData);
    sock.once('error', (err) => done(err));
    sock.once('close', () => done(new Error('upstream proxy closed before CONNECT completed')));
  });
}

function startProxyRelay({ routes, allowHosts, connectTimeoutMs = 8000, cooldownMs = 30000, log = () => {} }) {
  const parsedRoutes = Array.isArray(routes) ? routes : parseRoutes(routes);
  if (!parsedRoutes.length) throw new Error('proxy-relay requires at least one valid route');
  const allowed = allowHosts || buildAllowHosts();
  const routeState = parsedRoutes.map((r) => ({ route: r, failedUntil: 0 }));

  const server = http.createServer((_req, res) => {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('CONNECT tunnel only\n');
  });

  server.on('connect', async (req, clientSocket, head) => {
    const target = parseAuthority(req.url);
    if (!target || !isHostAllowed(target.host, allowed)) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const now = Date.now();
    // Try healthy routes first, then cooling-down routes as last resort.
    const ordered = [
      ...routeState.filter((s) => s.failedUntil <= now),
      ...routeState.filter((s) => s.failedUntil > now),
    ];

    let connected = null;
    for (const entry of ordered) {
      try {
        connected =
          entry.route.kind === 'direct'
            ? await dialDirect(target.host, target.port, connectTimeoutMs)
            : await dialViaProxy(entry.route, target.host, target.port, connectTimeoutMs);
        entry.failedUntil = 0;
        break;
      } catch (err) {
        entry.failedUntil = Date.now() + cooldownMs;
        log(`proxy-relay: route ${entry.route.raw} failed for ${target.host}:${target.port} (${err.message})`);
      }
    }

    if (!connected) {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const upstream = connected.socket;
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) upstream.write(head);
    if (connected.extra && connected.extra.length) clientSocket.write(connected.extra);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
    const tearDown = () => {
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on('error', tearDown);
    clientSocket.on('error', tearDown);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

// Ref-counted singleton per routes/allowlist config for worker subprocesses.
let activeRelay = null;

async function acquireRelay({ env = process.env, log = () => {} } = {}) {
  const raw = String(env.ARW_PROXY_ROUTES || '').trim();
  if (!raw) return null;
  const routes = parseRoutes(raw);
  if (!routes.length) return null;
  const allowHosts = buildAllowHosts(env);
  const key = `${raw}\0${allowHosts.join(',')}`;

  if (activeRelay && activeRelay.key === key) {
    activeRelay.refs += 1;
    const handle = activeRelay;
    let released = false;
    return {
      url: handle.relay.url,
      release: async () => {
        if (released) return;
        released = true;
        handle.refs -= 1;
        if (handle.refs <= 0 && activeRelay === handle) {
          activeRelay = null;
          await handle.relay.close();
        }
      },
    };
  }

  const relay = await startProxyRelay({ routes, allowHosts, log });
  const handle = { key, relay, refs: 1 };
  activeRelay = handle;
  let released = false;
  return {
    url: relay.url,
    release: async () => {
      if (released) return;
      released = true;
      handle.refs -= 1;
      if (handle.refs <= 0 && activeRelay === handle) {
        activeRelay = null;
        await handle.relay.close();
      }
    },
  };
}

module.exports = {
  parseRoutes,
  buildAllowHosts,
  isHostAllowed,
  startProxyRelay,
  acquireRelay,
};
