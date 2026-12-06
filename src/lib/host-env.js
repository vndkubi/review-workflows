'use strict';
// Read-only host JDK and build-tool detection used by interactive onboarding
// (`arw project onboard`). Never resolves dependencies or runs PR code.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { projectJavaLevel } = require('./java-ast');

const EXE = process.platform === 'win32' ? '.exe' : '';

function defaultRoots(env = process.env) {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const pf = [env.ProgramFiles || 'C:/Program Files', env['ProgramFiles(x86)']].filter(Boolean);
    return [...pf.flatMap((p) => ['Eclipse Adoptium', 'Java', 'Microsoft', 'Zulu', 'Amazon Corretto', 'BellSoft'].map((v) => path.join(p, v))), path.join(home, '.jdks')];
  }
  return ['/usr/lib/jvm', '/Library/Java/JavaVirtualMachines', path.join(home, '.sdkman', 'candidates', 'java'), path.join(home, '.jdks')];
}

// A JDK home: a release file naming the version and a javac.
function jdkAt(home) {
  for (const h of [home, path.join(home, 'Contents', 'Home')]) {
    try {
      const release = fs.readFileSync(path.join(h, 'release'), 'utf8');
      const m = /JAVA_VERSION="?(?:1\.)?(\d+)/.exec(release);
      if (m && fs.existsSync(path.join(h, 'bin', `javac${EXE}`))) return { home: h, version: Number(m[1]) };
    } catch {
      /* not a JDK */
    }
  }
  return null;
}

function findJdks({ roots = defaultRoots(), env = process.env } = {}) {
  const homes = [env.ARW_JAVA_HOME, env.JAVA_HOME].filter(Boolean);
  for (const r of roots) {
    try {
      for (const name of fs.readdirSync(r)) homes.push(path.join(r, name));
    } catch {
      /* no such root */
    }
  }
  const seen = new Set();
  const out = [];
  for (const h of homes) {
    const j = jdkAt(h);
    if (j && !seen.has(path.resolve(j.home))) {
      seen.add(path.resolve(j.home));
      out.push(j);
    }
  }
  return out.sort((a, b) => a.version - b.version);
}

// The smallest JDK at or above the project's level (the newest when the
// project declares none).
function pickJdk(level, jdks) {
  if (!jdks.length) return null;
  if (!level) return jdks[jdks.length - 1];
  return jdks.find((j) => j.version >= level) || null;
}

function whichOnPath(name) {
  const exts = process.platform === 'win32' ? ['.cmd', '.bat', '.exe', ''] : [''];
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      if (dir && fs.existsSync(p)) return p;
    }
  }
  return null;
}

// What the host needs for this toolchain: the build tool and a JDK. Returns
// { ok, java, env, tool } or { ok: false, reason }.
function hostPlan({ wt, toolchain, jdks = findJdks(), which = whichOnPath }) {
  if (toolchain !== 'maven' && toolchain !== 'gradle') return { ok: true, env: {}, java: null, tool: null };
  let tool;
  if (toolchain === 'maven') {
    const wrapper = process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw';
    tool = fs.existsSync(path.join(wt, wrapper)) ? (process.platform === 'win32' ? `.\\${wrapper}` : `./${wrapper}`) : which('mvn') ? 'mvn' : null;
    if (!tool) return { ok: false, reason: 'Maven is not installed on this host and the repository has no mvnw' };
  } else {
    const wrapper = process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';
    tool = fs.existsSync(path.join(wt, wrapper)) ? (process.platform === 'win32' ? `.\\${wrapper}` : `./${wrapper}`) : which('gradle') ? 'gradle' : null;
    if (!tool) return { ok: false, reason: 'Gradle is not installed on this host and the repository has no gradlew' };
  }
  const level = projectJavaLevel(wt);
  const jdk = pickJdk(level, jdks);
  if (!jdk) {
    const have = jdks.length ? `Java ${[...new Set(jdks.map((j) => j.version))].join(', ')}` : 'no JDK';
    return { ok: false, reason: `the project needs Java ${level}; this host has ${have} (install a JDK ${level}+ or set ARW_JAVA_HOME)` };
  }
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const env = { JAVA_HOME: jdk.home, [pathKey]: `${path.join(jdk.home, 'bin')}${path.delimiter}${process.env[pathKey] || ''}` };
  if (pathKey !== 'PATH') env.PATH = env[pathKey];
  return { ok: true, java: jdk.version, env, tool };
}

module.exports = { findJdks, pickJdk, whichOnPath, hostPlan, defaultRoots, jdkAt };
