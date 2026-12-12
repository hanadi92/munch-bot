// Keeps the bot from overloading Careem's MCP server:
// - a token bucket per Discord user and one for the whole bot (requests per minute),
// - a cap on requests running at the same time,
// - a short cache for read-only answers that rarely change (menus, search, item options),
// - a cooldown between /order and /voiceorder commands from the same user.
// Careem does not publish its limits, so every number is a setting (see .env.example).

export class RateLimitedError extends Error {
  /**
   * @param {string} message
   * @param {number} retryAfterMs how long until trying again makes sense
   */
  constructor(message, retryAfterMs) {
    super(message);
    this.name = 'RateLimitedError';
    this.retryAfterMs = Math.max(0, Math.ceil(retryAfterMs || 0));
  }

  get retryAfterSeconds() {
    return Math.max(1, Math.ceil(this.retryAfterMs / 1000));
  }
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Classic token bucket: `capacity` requests at once, refilled evenly over a minute. */
export class TokenBucket {
  constructor(perMinute, now = Date.now) {
    this.capacity = Math.max(1, perMinute);
    this.tokens = this.capacity;
    this.ratePerMs = perMinute / 60_000;
    this.now = now;
    this.updated = now();
  }

  refill() {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + (t - this.updated) * this.ratePerMs);
    this.updated = t;
  }

  /** Takes a token if one is free; otherwise returns how many ms until one will be. */
  take() {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - this.tokens) / this.ratePerMs);
  }

  get full() {
    this.refill();
    return this.tokens >= this.capacity;
  }
}

export class RateLimiter {
  /**
   * @param {ReturnType<import('../config.js').loadConfig>['rateLimit']} cfg
   * @param {{ now?: () => number, sleep?: (ms: number) => Promise<void> }} [clock]
   */
  constructor(cfg, { now = Date.now, sleep = realSleep } = {}) {
    this.cfg = cfg;
    this.now = now;
    this.sleep = sleep;
    this.users = new Map(); // userId -> TokenBucket
    this.global = cfg.globalPerMinute > 0 ? new TokenBucket(cfg.globalPerMinute, now) : null;
    this.running = 0;
    this.queue = [];
  }

  userBucket(userId) {
    if (!(this.cfg.userPerMinute > 0)) return null;
    let b = this.users.get(userId);
    if (!b) {
      b = new TokenBucket(this.cfg.userPerMinute, this.now);
      this.users.set(userId, b);
      if (this.users.size > 5000) this.prune();
    }
    return b;
  }

  prune() {
    for (const [id, b] of this.users) if (b.full) this.users.delete(id);
  }

  /** Waits for a token from the bucket, up to maxWaitMs; past that, refuses with RateLimitedError. */
  async takeFrom(bucket, who) {
    if (!bucket) return;
    let waited = 0;
    for (;;) {
      const wait = bucket.take();
      if (wait === 0) return;
      if (waited + wait > this.cfg.maxWaitMs) {
        throw new RateLimitedError(
          who === 'user' ? "You're going a bit fast. Try again in a few seconds." : 'Munch is busy right now. Try again in a few seconds.',
          wait,
        );
      }
      await this.sleep(wait);
      waited += wait;
    }
  }

  async acquireSlot() {
    if (!(this.cfg.concurrency > 0) || this.running < this.cfg.concurrency) {
      this.running += 1;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.running += 1;
  }

  releaseSlot() {
    this.running -= 1;
    const next = this.queue.shift();
    if (next) next();
  }

  /** Runs fn once a user token, a bot-wide token and a free slot are available. */
  async run(userId, fn) {
    await this.takeFrom(this.userBucket(userId), 'user');
    await this.takeFrom(this.global, 'global');
    await this.acquireSlot();
    try {
      return await fn();
    } finally {
      this.releaseSlot();
    }
  }
}

/** A small time-limited cache with a size cap (oldest entries go first). */
export class TtlCache {
  constructor({ ttlMs, maxEntries = 2000, now = Date.now }) {
    this.ttlMs = ttlMs;
    this.max = maxEntries;
    this.now = now;
    this.map = new Map();
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (this.now() > hit.expires) {
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key, value) {
    if (!(this.ttlMs > 0)) return;
    this.map.delete(key);
    this.map.set(key, { value, expires: this.now() + this.ttlMs });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }

  /** Drops every entry whose key starts with prefix (e.g. one user's entries). */
  clear(prefix = '') {
    for (const k of [...this.map.keys()]) if (k.startsWith(prefix)) this.map.delete(k);
  }
}

/** Minimum time between two commands of the same kind from one user. */
export class Cooldown {
  constructor({ ms, now = Date.now }) {
    this.ms = ms;
    this.now = now;
    this.last = new Map();
  }

  /** Records the use and returns 0, or returns the ms left to wait (and records nothing). */
  hit(key) {
    if (!(this.ms > 0)) return 0;
    const t = this.now();
    const prev = this.last.get(key);
    if (prev !== undefined && t - prev < this.ms) return this.ms - (t - prev);
    this.last.set(key, t);
    if (this.last.size > 5000) {
      for (const [k, v] of this.last) if (t - v >= this.ms) this.last.delete(k);
    }
    return 0;
  }
}

/** Read-only tools whose answers can be reused for a short while. Never carts, prices or orders. */
export const CACHEABLE_TOOLS = new Set([
  'user_info',
  'food_dish_search',
  'food_merchant_search',
  'food_get_restaurant_menu',
  'food_get_item_options',
  'food_search_restaurant_items',
]);

const RATE_LIMIT_TEXT = /\b429\b|rate.?limit|too many requests|throttl/i;

/** True when an error or error text means Careem asked us to slow down. */
export function isRateLimitError(text) {
  return RATE_LIMIT_TEXT.test(String(text || ''));
}

/** Reads a "retry after N seconds" hint from an error text, if there is one. */
export function retryAfterFrom(text, fallbackMs) {
  const m = /retry[- ]after[^0-9]{0,12}(\d+(?:\.\d+)?)\s*(ms|milliseconds|s|sec|seconds)?/i.exec(String(text || ''));
  if (!m) return fallbackMs;
  const n = Number(m[1]);
  return /^m/i.test(m[2] || '') ? n : n * 1000;
}
