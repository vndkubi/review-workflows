'use strict';
// Host environment discovery (`host-env.js`): JDK enumeration, version selection,
// and read-only build tool planning (`hostPlan`) used by `arw project onboard`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, write, sh } = require('./helpers');
const hostEnv = require('../src/lib/host-env');

function jdk(root, name, version) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'release'), `JAVA_VERSION="${version}"\nIMPLEMENTOR="Eclipse Adoptium"\n`);
  fs.writeFileSync(path.join(dir, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac'), '');
  return dir;
}

test('host JDKs: found under the usual roots, the smallest one the project needs is picked', () => {
  const root = tmpDir('arw-jdks-');
  const j11 = jdk(root, 'jdk-11.0.31.11-hotspot', '11.0.31');
  const j17 = jdk(root, 'jdk-17.0.14+7', '17.0.14');
  const j21 = jdk(root, 'jdk-21.0.6+7', '21.0.6');
  fs.mkdirSync(path.join(root, 'not-a-jdk'));
  const found = hostEnv.findJdks({ roots: [root], env: {} });
  assert.deepEqual(found.map((j) => j.version), [11, 17, 21]);
  assert.equal(hostEnv.pickJdk(17, found).home, j17);
  assert.equal(hostEnv.pickJdk(11, found).home, j11);
  assert.equal(hostEnv.pickJdk(null, found).home, j21, 'no level declared: the newest');
  assert.equal(hostEnv.pickJdk(25, found), null);
  // ARW_JAVA_HOME counts too.
  assert.equal(hostEnv.findJdks({ roots: [], env: { ARW_JAVA_HOME: j21 } })[0].home, j21);
});

function mavenProject(level) {
  const dir = tmpDir('arw-host-mvn-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'pom.xml', `<project><modelVersion>4.0.0</modelVersion><groupId>a</groupId><artifactId>b</artifactId><version>1</version><properties><java.version>${level}</java.version></properties></project>\n`);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  return { dir, base: sh(dir, ['rev-parse', 'HEAD']) };
}

test('host plan: the build tool and a JDK the project needs, or the reason there is none', () => {
  const root = tmpDir('arw-jdks-');
  const jdks = hostEnv.findJdks({ roots: [root], env: { ARW_JAVA_HOME: jdk(root, 'jdk-11', '11.0.2') } });
  const p17 = mavenProject(17);
  const blocked = hostEnv.hostPlan({ wt: p17.dir, toolchain: 'maven', jdks, which: () => '/usr/bin/mvn' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /needs Java 17; this host has Java 11 \(install a JDK 17\+ or set ARW_JAVA_HOME\)/);
  const p11 = mavenProject(11);
  const ok = hostEnv.hostPlan({ wt: p11.dir, toolchain: 'maven', jdks, which: () => '/usr/bin/mvn' });
  assert.equal(ok.ok, true);
  assert.equal(ok.java, 11);
  assert.match(ok.env.PATH, /jdk-11[\\/]bin/);
  write(p11.dir, process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw', '');
  const wrapped = hostEnv.hostPlan({ wt: p11.dir, toolchain: 'maven', jdks, which: () => null });
  assert.equal(wrapped.tool, process.platform === 'win32' ? '.\\mvnw.cmd' : './mvnw', 'the wrapper by an explicit path');
  fs.rmSync(path.join(p11.dir, process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw'));
  const noMvn = hostEnv.hostPlan({ wt: p11.dir, toolchain: 'maven', jdks, which: () => null });
  assert.match(noMvn.reason, /Maven is not installed on this host and the repository has no mvnw/);
});
