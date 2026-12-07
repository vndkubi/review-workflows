'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { tmpDir } = require('./helpers');
const git = require('../src/lib/git');
const { parsePatch } = require('../src/lib/patch');
const { analyzeImpact, indexAll, callSites } = require('../src/lib/impact');
const { buildFlowSpines } = require('../src/lib/flow-spine');
const graphIndex = require('../src/lib/graph/graph-index');

function sh(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function writeFiles(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('Code Graph v3: inverted index parity, transitive interface + chained DI receiver, and graph_v3 schema', () => {
  const dir = tmpDir('arw-cg3-');
  sh(dir, ['init', '-q', '-b', 'main']);
  const baseFiles = {
    'spi/UserProvider.java': `package org.acme.models;
public interface UserProvider {
    void addFederatedIdentity(String realm, String user);
    void removeUser(String user);
}
`,
    'spi/KeycloakSession.java': `package org.acme.models;
public interface KeycloakSession {
    UserProvider users();
    <T> T getProvider(Class<T> clazz);
}
`,
    'cache/UserCache.java': `package org.acme.cache;
import org.acme.models.UserProvider;
public interface UserCache extends UserProvider {
}
`,
    'cache/UserCacheSession.java': `package org.acme.cache.infinispan;
import org.acme.cache.UserCache;
public class UserCacheSession implements UserCache {
    @Override
    public void addFederatedIdentity(String realm, String user) {
        persistLink(realm, user);
    }
    @Override
    public void removeUser(String user) {
        evict(user);
    }
    private void persistLink(String realm, String user) {}
    private void evict(String user) {}
}
`,
    'rest/UserResource.java': `package org.acme.services.resources;
import org.acme.models.KeycloakSession;
import org.acme.models.UserProvider;
import javax.ws.rs.Path;
import javax.ws.rs.POST;
import javax.ws.rs.DELETE;

@Path("/users")
public class UserResource {
    protected final KeycloakSession session;

    public UserResource(KeycloakSession session) {
        this.session = session;
    }

    @POST
    @Path("/{id}/federated-identity")
    public void linkIdentity(String id) {
        session.users().addFederatedIdentity("master", id);
    }

    @DELETE
    @Path("/{id}")
    public void deleteUser(String id) {
        session.getProvider(UserProvider.class).removeUser(id);
    }
}
`,
  };
  writeFiles(dir, baseFiles);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');

  writeFiles(dir, {
    'cache/UserCacheSession.java': `package org.acme.cache.infinispan;
import org.acme.cache.UserCache;
public class UserCacheSession implements UserCache {
    @Override
    public void addFederatedIdentity(String realm, String user) {
        persistLink(realm, user);
        auditLink(user);
    }
    @Override
    public void removeUser(String user) {
        evict(user);
    }
    private void persistLink(String realm, String user) {}
    private void auditLink(String user) {}
    private void evict(String user) {}
}
`,
  });
  sh(dir, ['commit', '-q', '-am', 'head']);
  const head = git.revParse(dir, 'HEAD');
  const patch = git.diffPatch(dir, base, head);
  const parsed = parsePatch(patch);

  let indexes = [];
  const impact = withEnv({ ARW_JAVA_AST: 'off', ARW_INDEX_CACHE: 'off' }, () => analyzeImpact({
    cwd: dir,
    base,
    parsed,
    related: [],
    onIndexes: (l) => { indexes = l; },
  }));

  // 1. Parity test: linear scan vs inverted lookup for callSites when graphCtx is attached
  const graphCtx = {
    inverted: graphIndex.buildInvertedIndex(indexes),
    hierarchyMaps: graphIndex.buildHierarchyMaps(indexes),
    returnTypes: graphIndex.buildMethodReturnTypes(indexes),
  };
  const hierarchy = graphCtx.hierarchyMaps.supers;
  const target = {
    name: 'addFederatedIdentity',
    owner: 'UserCacheSession',
    path: 'cache/UserCacheSession.java',
    start: 4,
    end: 8,
    index: graphCtx.inverted.byPath.get('cache/UserCacheSession.java'),
  };
  const linearOnly = callSites(target, indexes, hierarchy, null, null);
  assert.equal(linearOnly.some((s) => s.file === 'rest/UserResource.java' && s.confidence === 'interface'), false, 'linear scan without v3 missed chained interface call');

  const withV3 = callSites(target, indexes, hierarchy, null, graphCtx);
  const v3Hit = withV3.find((s) => s.file === 'rest/UserResource.java');
  assert.ok(v3Hit, 'v3 graphCtx resolved session.users().addFederatedIdentity(...)');
  assert.equal(v3Hit.confidence, 'interface');
  assert.equal(v3Hit.via, 'UserProvider');

  // Also test service-locator getProvider(UserProvider.class).removeUser(...)
  const removeTarget = {
    name: 'removeUser',
    owner: 'UserCacheSession',
    path: 'cache/UserCacheSession.java',
    start: 9,
    end: 12,
    index: graphCtx.inverted.byPath.get('cache/UserCacheSession.java'),
  };
  const removeHit = callSites(removeTarget, indexes, hierarchy, null, graphCtx).find((s) => s.file === 'rest/UserResource.java');
  assert.ok(removeHit);
  assert.equal(removeHit.confidence, 'interface');
  assert.equal(removeHit.via, 'UserProvider');

  // 2. analyzeImpact + buildFlowSpines traces UserCacheSession.addFederatedIdentity -> UserResource.linkIdentity JAX-RS
  const impHit = impact.edges.find((e) => e.from.path === 'rest/UserResource.java' && e.to.symbol === 'UserCacheSession.addFederatedIdentity');
  assert.ok(impHit, 'analyzeImpact found UserResource -> UserCacheSession edge');
  assert.equal(impHit.confidence, 'interface');
  assert.equal(impHit.via, 'UserProvider');

  const flows = buildFlowSpines({ cwd: dir, base, head, impact, callees: null, indexes, parsed, maxEntrypoints: 5 });
  assert.equal(flows.fanout_mode, 'full');
  assert.ok(flows.flows.length >= 1, 'should trace back to JAX-RS UserResource.linkIdentity');
  assert.match(flows.flows[0].entrypoint.label, /POST \/users\/\{id\}\/federated-identity/);
  assert.ok(flows.graph_v3);
  assert.equal(flows.graph_v3.schema_version, '3.0');
  assert.ok(flows.graph_v3.edges.some((e) => e.kind === 'implements' && e.via === 'UserProvider'));
});

test('Code Graph v3: production callers always beat test callers under ARW_IMPACT_MAX_EDGES', () => {
  const dir = tmpDir('arw-cg3-quota-');
  sh(dir, ['init', '-q', '-b', 'main']);
  const files = {
    'src/main/java/com/acme/CoreService.java': `package com.acme;
public class CoreService {
    public int compute(int n) {
        return n + 1;
    }
}
`,
    'src/main/java/com/acme/ApiController.java': `package com.acme;
import javax.ws.rs.Path;
import javax.ws.rs.GET;

@Path("/calc")
public class ApiController {
    private final CoreService svc = new CoreService();
    @GET
    public int getCalc(int n) {
        return svc.compute(n);
    }
}
`,
  };
  for (let i = 1; i <= 45; i += 1) {
    files[`src/test/java/com/acme/Core${String(i).padStart(2, '0')}Test.java`] = `package com.acme;
public class Core${String(i).padStart(2, '0')}Test {
    private final CoreService svc = new CoreService();
    public int testCompute() {
        return svc.compute(${i});
    }
}
`;
  }
  writeFiles(dir, files);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');

  writeFiles(dir, {
    'src/main/java/com/acme/CoreService.java': `package com.acme;
public class CoreService {
    public int compute(int n) {
        return n * 2;
    }
}
`,
  });
  sh(dir, ['commit', '-q', '-am', 'head']);
  const head = git.revParse(dir, 'HEAD');
  const parsed = parsePatch(git.diffPatch(dir, base, head));

  const res = withEnv({ ARW_JAVA_AST: 'off', ARW_INDEX_CACHE: 'off', ARW_IMPACT_MAX_EDGES: '10' }, () => analyzeImpact({ cwd: dir, base, parsed }));
  const lvl1 = res.edges.filter((e) => e.level === 1);
  assert.equal(lvl1.length, 10);
  assert.ok(lvl1.some((e) => e.from.path === 'src/main/java/com/acme/ApiController.java'), 'production entrypoint must never be crowded out by 45 test callers');
  assert.equal(lvl1[0].from.path, 'src/main/java/com/acme/ApiController.java');
});
