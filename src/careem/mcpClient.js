// Thin wrapper over the MCP SDK: one connection per Discord user, carrying that user's Careem token.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CACHEABLE_TOOLS, RateLimitedError, isRateLimitError, retryAfterFrom } from './limiter.js';

const IDLE_CLOSE_MS = 5 * 60 * 1000;
const AUTH_ERROR = /authorization|token missing|missing request headers|x-user-id|unauthor|401/i;

export class NotLinkedError extends Error {
  constructor() {
    super('Your Careem account is not linked. Run /link first.');
    this.name = 'NotLinkedError';
  }
}

export class CareemToolError extends Error {
  constructor(tool, message) {
    super(message);
    this.name = 'CareemToolError';
    this.tool = tool;
  }
}

export class CareemMcp {
  /**
   * @param {object} opts
   * @param {string} opts.url
   * @param {import('./oauth.js').CareemAuth} opts.auth
   * @param {import('./limiter.js').RateLimiter} [opts.limiter] per-user and bot-wide request limits
   * @param {import('./limiter.js').TtlCache} [opts.cache] short cache for read-only answers
   * @param {{ defaultRetryMs: number, maxRetryMs: number }} [opts.backoff] waiting when Careem says "too many requests"
   * @param {(ms: number) => Promise<void>} [opts.sleep]
   */
  constructor({ url, auth, limiter = null, cache = null, backoff = { defaultRetryMs: 2000, maxRetryMs: 10_000 }, sleep }) {
    this.url = url;
    this.auth = auth;
    this.limiter = limiter;
    this.cache = cache;
    this.backoff = backoff;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.conns = new Map(); // userId -> { client, token, timer }
  }

  async connect(userId, token) {
    const transport = new StreamableHTTPClientTransport(new URL(this.url), {
      requestInit: { headers: token && token !== 'sandbox' ? { Authorization: `Bearer ${token}` } : {} },
    });
    const client = new Client({ name: 'careem-discord-bot', version: '0.1.0' });
    await client.connect(transport);
    return client;
  }

  async getClient(userId, { forceRefresh = false } = {}) {
    const token = await this.auth.getAccessToken(userId, { forceRefresh });
    if (!token) throw new NotLinkedError();
    const existing = this.conns.get(userId);
    if (existing && existing.token === token) {
      this.touch(userId);
      return existing.client;
    }
    if (existing) await this.drop(userId);
    const client = await this.connect(userId, token);
    this.conns.set(userId, { client, token, timer: null });
    this.touch(userId);
    return client;
  }

  touch(userId) {
    const c = this.conns.get(userId);
    if (!c) return;
    clearTimeout(c.timer);
    c.timer = setTimeout(() => this.drop(userId), IDLE_CLOSE_MS);
    c.timer.unref?.();
  }

  async drop(userId) {
    const c = this.conns.get(userId);
    if (!c) return;
    this.conns.delete(userId);
    clearTimeout(c.timer);
    await c.client.close().catch(() => {});
  }

  async closeAll() {
    await Promise.all([...this.conns.keys()].map((u) => this.drop(u)));
  }

  /**
   * Calls a Careem tool for a user and returns its output object.
   * - Every request goes through the rate limiter (per user, bot-wide, and a cap on parallel requests).
   * - Read-only answers that rarely change are cached briefly.
   * - Mutating tools are never retried after the request was sent, except when Careem rejected the token,
   *   in which case the call never ran.
   * - When Careem says "too many requests", a read waits as asked and tries once more; a change
   *   (cart, checkout) is not retried and the user is told to try again.
   */
  async call(userId, name, args, { mutating = false } = {}) {
    const cacheKey = !mutating && this.cache && CACHEABLE_TOOLS.has(name) ? `${userId}|${name}|${stableJson(args)}` : null;
    if (cacheKey) {
      const hit = this.cache.get(cacheKey);
      if (hit !== undefined) return structuredClone(hit);
    }
    let attempt = 0;
    let slowedDown = false;
    const tooMany = async (detail) => {
      const wait = Math.min(retryAfterFrom(detail, this.backoff.defaultRetryMs), this.backoff.maxRetryMs);
      if (!mutating && !slowedDown) {
        slowedDown = true;
        await this.sleep(wait);
        return true; // try once more
      }
      throw new RateLimitedError('Careem is busy right now. Try again in a few seconds.', wait);
    };
    for (;;) {
      attempt += 1;
      let client;
      try {
        client = await this.getClient(userId, { forceRefresh: attempt > 1 && !slowedDown });
      } catch (err) {
        if (err instanceof NotLinkedError) throw err;
        await this.drop(userId);
        if (isRateLimitError(err.message) && (await tooMany(err.message))) continue;
        if (AUTH_ERROR.test(err.message) && attempt === 1) continue; // token rejected on connect: refresh once
        if (AUTH_ERROR.test(err.message)) throw new NotLinkedError();
        if (attempt === 1) continue;
        throw new CareemToolError(name, `Careem is not reachable right now (${err.message}).`);
      }
      let result;
      try {
        result = this.limiter
          ? await this.limiter.run(userId, () => client.callTool({ name, arguments: args }))
          : await client.callTool({ name, arguments: args });
      } catch (err) {
        if (err instanceof RateLimitedError) throw err; // our own limit: nothing was sent
        await this.drop(userId);
        if (isRateLimitError(err.message) && (await tooMany(err.message))) continue; // rejected, not run
        if (AUTH_ERROR.test(err.message) && attempt === 1) continue; // rejected before the tool ran
        if (AUTH_ERROR.test(err.message)) throw new NotLinkedError();
        if (!mutating && attempt === 1) continue; // network hiccup on a read: retry once
        const e = new CareemToolError(
          name,
          mutating
            ? `Careem did not answer (${err.message}). This change may or may not have gone through.`
            : `Careem is not reachable right now (${err.message}).`,
        );
        e.uncertain = mutating; // the request may have reached Careem
        throw e;
      }
      const text = result.content?.find((c) => c.type === 'text')?.text;
      if (result.isError) {
        if (isRateLimitError(text) && (await tooMany(text))) continue;
        if (AUTH_ERROR.test(text || '') && attempt === 1) {
          await this.drop(userId);
          continue; // refresh the token and try again; the tool did not run
        }
        if (AUTH_ERROR.test(text || '')) throw new NotLinkedError();
        throw new CareemToolError(name, text || 'Careem returned an error');
      }
      let out = result.structuredContent;
      if (!out && text) {
        try {
          out = JSON.parse(text);
        } catch {
          out = { text };
        }
      }
      out = out || {};
      if (out.error) {
        if (isRateLimitError(out.error) && (await tooMany(out.error))) continue;
        throw new CareemToolError(name, String(out.error));
      }
      if (cacheKey) this.cache.set(cacheKey, structuredClone(out));
      return out;
    }
  }

  /** Forgets cached answers for a user (e.g. after unlinking). */
  forget(userId) {
    this.cache?.clear(`${userId}|`);
  }
}

/** JSON with sorted keys, so the same arguments always make the same cache key. */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
