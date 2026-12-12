// Careem Identity login: OAuth 2.0 Authorization Code with PKCE (S256), public client, no secret.
import { createHash, randomBytes } from 'node:crypto';

const PENDING_TTL_MS = 10 * 60 * 1000;

export function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createPkcePair() {
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export class CareemAuth {
  /**
   * @param {object} opts
   * @param {ReturnType<import('../config.js').loadConfig>} opts.config
   * @param {import('./tokenStore.js').TokenStore} opts.tokenStore
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor({ config, tokenStore, fetchImpl = fetch }) {
    this.cfg = config.careem;
    this.web = config.web;
    this.store = tokenStore;
    this.fetch = fetchImpl;
    this.pending = new Map(); // state -> { userId, verifier, createdAt, onDone }
    this.endpoints = null;
    this.refreshing = new Map(); // userId -> Promise
  }

  get redirectUri() {
    return `${this.web.publicBaseUrl}${this.web.callbackPath}`;
  }

  async discover() {
    if (this.endpoints) return this.endpoints;
    const fallback = {
      authorization_endpoint: `${this.cfg.identityUrl}/authorize`,
      token_endpoint: `${this.cfg.identityUrl}/token`,
    };
    try {
      const res = await this.fetch(`${this.cfg.identityUrl}/.well-known/openid-configuration`);
      if (!res.ok) throw new Error(`discovery HTTP ${res.status}`);
      const doc = await res.json();
      this.endpoints = {
        authorization_endpoint: doc.authorization_endpoint || fallback.authorization_endpoint,
        token_endpoint: doc.token_endpoint || fallback.token_endpoint,
        revocation_endpoint: doc.revocation_endpoint,
      };
    } catch (err) {
      console.warn(`[oauth] discovery failed (${err.message}); using documented endpoints`);
      this.endpoints = fallback;
    }
    return this.endpoints;
  }

  /** Starts a link for a Discord user. Returns the short URL the user opens in a browser. */
  startLink(userId, onDone) {
    this.prunePending();
    const state = base64url(randomBytes(24));
    const { verifier, challenge } = createPkcePair();
    this.pending.set(state, { userId, verifier, challenge, createdAt: Date.now(), onDone });
    return `${this.web.publicBaseUrl}${this.web.startPath}?s=${encodeURIComponent(state)}`;
  }

  /** Builds Careem's authorize URL for a pending state (called when the user opens the short URL). */
  async authorizeUrl(state) {
    const p = this.pending.get(state);
    if (!p || Date.now() - p.createdAt > PENDING_TTL_MS) return null;
    const { authorization_endpoint } = await this.discover();
    const url = new URL(authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.cfg.clientId);
    url.searchParams.set('redirect_uri', this.redirectUri);
    url.searchParams.set('scope', this.cfg.scopes);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', p.challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (this.cfg.sendResource) url.searchParams.set('resource', this.cfg.mcpUrl);
    return url.toString();
  }

  /** Handles the redirect back from Careem. Returns { ok, userId?, error? }. */
  async handleCallback({ code, state, error }) {
    const p = state ? this.pending.get(state) : null;
    if (state) this.pending.delete(state);
    if (!p || Date.now() - p.createdAt > PENDING_TTL_MS) return { ok: false, error: 'This login link expired. Run /link again in Discord.' };
    if (error || !code) {
      await p.onDone?.({ ok: false, error: error || 'missing code' });
      return { ok: false, userId: p.userId, error: 'Careem login was cancelled or failed.' };
    }
    try {
      const tokens = await this.tokenRequest({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.redirectUri,
        code_verifier: p.verifier,
      });
      await this.store.set(p.userId, tokens);
      await p.onDone?.({ ok: true });
      return { ok: true, userId: p.userId };
    } catch (err) {
      console.error('[oauth] token exchange failed:', err.message);
      await p.onDone?.({ ok: false, error: err.message });
      return { ok: false, userId: p.userId, error: 'Could not finish the Careem login. Try /link again.' };
    }
  }

  async tokenRequest(params) {
    const { token_endpoint } = await this.discover();
    const body = new URLSearchParams({ client_id: this.cfg.clientId, ...params });
    if (this.cfg.sendResource) body.set('resource', this.cfg.mcpUrl);
    const res = await this.fetch(token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) {
      throw new Error(`token endpoint HTTP ${res.status}: ${json.error_description || json.error || 'no access_token'}`);
    }
    return {
      access_token: json.access_token,
      refresh_token: json.refresh_token || params.refresh_token || null,
      expires_at: Date.now() + (Number(json.expires_in) || 3600) * 1000,
      scope: json.scope || this.cfg.scopes,
    };
  }

  /** Returns a usable access token for the user, refreshing when needed, or null if not linked. */
  async getAccessToken(userId, { forceRefresh = false } = {}) {
    if (this.cfg.authMode === 'none') return 'sandbox';
    const tokens = await this.store.get(userId);
    if (!tokens) return null;
    const fresh = tokens.expires_at - Date.now() > 60_000;
    if (fresh && !forceRefresh) return tokens.access_token;
    if (!tokens.refresh_token) return fresh ? tokens.access_token : null;
    if (!this.refreshing.has(userId)) {
      const job = this.tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })
        .then(async (t) => {
          await this.store.set(userId, t);
          return t.access_token;
        })
        .catch(async (err) => {
          console.warn(`[oauth] refresh failed for ${userId}: ${err.message}`);
          await this.store.delete(userId);
          return null;
        })
        .finally(() => this.refreshing.delete(userId));
      this.refreshing.set(userId, job);
    }
    return this.refreshing.get(userId);
  }

  async isLinked(userId) {
    if (this.cfg.authMode === 'none') return true;
    return Boolean(await this.store.get(userId));
  }

  /** Deletes the user's tokens and asks Careem to revoke the refresh token when it supports revocation. */
  async unlink(userId) {
    const tokens = await this.store.get(userId);
    const existed = await this.store.delete(userId);
    if (tokens?.refresh_token) {
      const { revocation_endpoint } = await this.discover();
      if (revocation_endpoint) {
        await this.fetch(revocation_endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: this.cfg.clientId, token: tokens.refresh_token, token_type_hint: 'refresh_token' }),
        }).catch(() => {});
      }
    }
    return existed;
  }

  prunePending() {
    const now = Date.now();
    for (const [s, p] of this.pending) if (now - p.createdAt > PENDING_TTL_MS) this.pending.delete(s);
  }
}
