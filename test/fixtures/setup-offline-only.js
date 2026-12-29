'use strict';

// Loaded only by the onboarding CLI test. Keep the real readiness rules
// and CLI formatting, with just Node and Git available to the checker.
const setup = require('../../src/lib/setup');
const check = setup.checkEnvironment;
setup.checkEnvironment = () => check({
  probe(id) {
    const ok = id === 'node' || id === 'git';
    return { ok, detail: ok ? 'available' : 'missing' };
  },
});
