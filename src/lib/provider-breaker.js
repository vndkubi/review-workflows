'use strict';
// In-process provider circuit breaker shared across parallel workers of one run.
// Trips only on consecutive transport/provider failures (network, stall, rate_limit)
// so a provider outage pauses new calls during cooldown instead of burning budget.
const { envInt } = require('./util');

const TRIP_CLASSES = new Set(['network', 'stall', 'rate_limit']);

class ProviderBreaker {
  constructor({ threshold, cooldownMs, now = () => Date.now() } = {}) {
    this.threshold = threshold !== undefined ? Number(threshold) : envInt('ARW_PROVIDER_BREAKER', 5);
    this.cooldownMs = cooldownMs !== undefined ? Number(cooldownMs) : envInt('ARW_PROVIDER_BREAKER_COOLDOWN_MS', 60000);
    this.now = now;
    this.state = 'CLOSED';
    this.failures = 0;
    this.openedAt = 0;
    this.halfOpenInFlight = false;
  }

  enabled() {
    return this.threshold > 0;
  }

  beforeCall() {
    if (!this.enabled() || this.state === 'CLOSED') return { open: false, halfOpen: false, waitMs: 0 };
    if (this.state === 'OPEN') {
      const elapsed = this.now() - this.openedAt;
      if (elapsed < this.cooldownMs) {
        return { open: true, halfOpen: false, waitMs: Math.max(1, this.cooldownMs - elapsed), failures: this.failures };
      }
      this.state = 'HALF_OPEN';
      this.halfOpenInFlight = true;
      return { open: false, halfOpen: true, waitMs: 0 };
    }
    // HALF_OPEN: allow only one probe call at a time; others wait briefly.
    if (this.halfOpenInFlight) {
      return { open: true, halfOpen: true, waitMs: Math.min(2000, Math.max(50, Math.floor(this.cooldownMs / 4))), failures: this.failures };
    }
    this.halfOpenInFlight = true;
    return { open: false, halfOpen: true, waitMs: 0 };
  }

  recordSuccess() {
    this.failures = 0;
    this.state = 'CLOSED';
    this.openedAt = 0;
    this.halfOpenInFlight = false;
  }

  recordFailure(errorClass) {
    if (!this.enabled()) return;
    if (!TRIP_CLASSES.has(errorClass)) {
      if (this.state === 'HALF_OPEN') this.halfOpenInFlight = false;
      return;
    }
    this.failures += 1;
    if (this.state === 'HALF_OPEN' || this.failures >= this.threshold) {
      this.state = 'OPEN';
      this.openedAt = this.now();
      this.halfOpenInFlight = false;
    }
  }

  async waitForSlot({ label = '', log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxWaits = 3 } = {}) {
    for (let i = 0; i <= maxWaits; i += 1) {
      const status = this.beforeCall();
      if (!status.open) return { ok: true, halfOpen: status.halfOpen };
      if (i === maxWaits) return { ok: false, reason: `provider circuit breaker OPEN after ${this.failures} consecutive transport/provider failures` };
      log(`provider breaker OPEN (${this.failures} failures) before ${label || 'job'}; cooling down ${status.waitMs} ms`);
      await sleep(status.waitMs);
    }
    return { ok: false, reason: 'provider circuit breaker OPEN' };
  }
}

module.exports = { ProviderBreaker, TRIP_CLASSES };
