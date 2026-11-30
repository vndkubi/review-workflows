'use strict';
// Phase 6E TDD: Opt-in loopback LLM failover proxy relay (CONNECT tunnel,
// dead-proxy -> DIRECT failover, host allowlist enforcement).
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { parseRoutes, isHostAllowed, startProxyRelay, acquireRelay } = require('../src/lib/proxy-relay');

function connectTunnel(relayPort, authority) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port: relayPort });
    let buf = Buffer.alloc(0);
    sock.once('connect', () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      sock.removeListener('data', onData);
      const statusLine = buf.slice(0, idx).toString('latin1').split('\r\n')[0];
      resolve({ statusLine, sock, rest: buf.slice(idx + 4) });
    };
    sock.on('data', onData);
    sock.once('error', reject);
  });
}

test('6E: parseRoutes and isHostAllowed enforce exact and wildcard provider allowlist', () => {
  const routes = parseRoutes('http://proxy1.local:8080, DIRECT, invalid-entry');
  assert.equal(routes.length, 2);
  assert.equal(routes[0].kind, 'proxy');
  assert.equal(routes[0].host, 'proxy1.local');
  assert.equal(routes[0].port, 8080);
  assert.equal(routes[1].kind, 'direct');

  assert.equal(isHostAllowed('api.openai.com', ['api.openai.com', '*.openai.azure.com']), true);
  assert.equal(isHostAllowed('team.openai.azure.com', ['api.openai.com', '*.openai.azure.com']), true);
  assert.equal(isHostAllowed('evil.example.com', ['api.openai.com', '*.openai.azure.com']), false);
  assert.equal(isHostAllowed('169.254.169.254', ['api.openai.com']), false);
});

test('6E: startProxyRelay fails over from dead proxy route to DIRECT and moves raw bytes end-to-end', async () => {
  // Start a local echo TCP server simulating an upstream TLS endpoint.
  const echo = net.createServer((c) => {
    c.on('data', (d) => c.write(Buffer.concat([Buffer.from('ECHO:'), d])));
  });
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const echoPort = echo.address().port;

  // Pick a guaranteed closed port for the dead primary proxy.
  const dead = net.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const deadPort = dead.address().port;
  await new Promise((r) => dead.close(r));

  const relay = await startProxyRelay({
    routes: `http://127.0.0.1:${deadPort},DIRECT`,
    allowHosts: ['127.0.0.1'],
    connectTimeoutMs: 1000,
  });

  try {
    // 1. Disallowed host gets 403 Forbidden.
    const blocked = await connectTunnel(relay.port, 'evil.example.com:443');
    assert.match(blocked.statusLine, /403 Forbidden/);
    blocked.sock.destroy();

    // 2. Allowed host fails over from dead proxy to DIRECT and tunnels bytes.
    const ok = await connectTunnel(relay.port, `127.0.0.1:${echoPort}`);
    assert.match(ok.statusLine, /200 Connection Established/);
    const reply = await new Promise((resolve, reject) => {
      ok.sock.once('data', (d) => resolve(d.toString('utf8')));
      ok.sock.once('error', reject);
      ok.sock.write('hello-tls-bytes');
    });
    assert.equal(reply, 'ECHO:hello-tls-bytes');
    ok.sock.destroy();
  } finally {
    await relay.close();
    await new Promise((r) => echo.close(r));
  }
});

test('6E: acquireRelay is a no-op when ARW_PROXY_ROUTES is unset and ref-counted when set', async () => {
  assert.equal(await acquireRelay({ env: {} }), null);
  const h1 = await acquireRelay({ env: { ARW_PROXY_ROUTES: 'DIRECT' } });
  const h2 = await acquireRelay({ env: { ARW_PROXY_ROUTES: 'DIRECT' } });
  assert.ok(h1 && h2);
  assert.equal(h1.url, h2.url);
  assert.match(h1.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  await h1.release();
  await h2.release();
});
