'use strict';
// Trusted language adapter registry.
// All packs live inside ARW (src/lib/packs/*, hashed by freeze.js:toolDigest)
// and are NEVER loaded from reviewed checkouts. Packs contribute leads,
// triggers, boundary signals, test matchers, and contract extractors — never
// findings directly.
const path = require('node:path');
const java = require('../packs/java');
const python = require('../packs/python');
const typescript = require('../packs/typescript');
const go = require('../packs/go');
const kotlin = require('../packs/kotlin');
const swift = require('../packs/swift');
const rust = require('../packs/rust');

const PACKS = [java, python, typescript, go, kotlin, swift, rust];

const BY_EXT = new Map();
for (const p of PACKS) {
  for (const ext of p.extensions || []) BY_EXT.set(ext.toLowerCase(), p);
}

function packForPath(rel) {
  if (!rel) return null;
  const ext = path.posix.extname(String(rel)).toLowerCase();
  return BY_EXT.get(ext) || null;
}

function packsForFiles(files) {
  const list = files || [];
  return PACKS.filter((p) => p.detect(list));
}

function allViewpointRules() {
  return PACKS.flatMap((p) => p.viewpointRules || []);
}

function allSignals() {
  return PACKS.flatMap((p) => p.signals || []);
}

function allTestMatchers() {
  return PACKS.map((p) => p.testPatterns).filter(Boolean);
}

function endpointsFor(rel, rawText, target) {
  const pack = packForPath(rel);
  if (!pack || typeof pack.endpoints !== 'function') return [];
  return pack.endpoints(rawText, target);
}

module.exports = {
  PACKS,
  packForPath,
  packsForFiles,
  allViewpointRules,
  allSignals,
  allTestMatchers,
  endpointsFor,
};
