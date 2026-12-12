import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { TokenStore } from '../src/careem/tokenStore.js';
import { CareemAuth, base64url } from '../src/careem/oauth.js';
import { CareemMcp, NotLinkedError } from '../src/careem/mcpClient.js';
import { FoodService } from '../src/careem/food.js';
import { createCareemMock } from '../src/mock/careemMock.js';
import { createWebServer } from '../src/web/server.js';

async function setup({ mcpUrl = 'https://mcp.example/mcp', tokenResponses = [] } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'oauth-'));
  const key = randomBytes(32).toString('base64');
  const config = loadConfig({
    careem: { authMode: 'oauth', clientId: 'client-123', mcpUrl, identityUrl: 'https://identity.example' },
    web: { publicBaseUrl: 'https://bot.example', port: 0 },
    storage: { dataDir, encryptionKey: key },
  });
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    if (String(url).endsWith('/.well-known/openid-configuration')) {
      return Response.json({ authorization_endpoint: 'https://identity.example/authorize', token_endpoint: 'https://identity.example/token', revocation_endpoint: 'https://identity.example/revoke' });
    }
    if (String(url).endsWith('/token')) return Response.json(tokenResponses.shift() || { error: 'invalid_grant' }, { status: tokenResponses.length >= 0 ? 200 : 400 });
    if (String(url).endsWith('/revoke')) return new Response(null, { status: 200 });
    return new Response('no', { status: 404 });
  };
  const store = new TokenStore({ dataDir, encryptionKey: key });
  const auth = new CareemAuth({ config, tokenStore: store, fetchImpl });
  return { config, store, auth, requests, dataDir, key };
}

test('link flow: PKCE authorize URL, code exchange, encrypted storage, refresh, unlink', async () => {
  const t = await setup({
    tokenResponses: [
      { access_token: 'AT-1', refresh_token: 'RT-1', expires_in: 3600 },
      { access_token: 'AT-2', refresh_token: 'RT-2', expires_in: 3600 },
    ],
  });
  let done;
  const short = t.auth.startLink('user-7', (r) => (done = r));
  assert.match(short, /^https:\/\/bot\.example\/careem\/start\?s=/);
  const state = new URL(short).searchParams.get('s');

  const authorize = new URL(await t.auth.authorizeUrl(state));
  assert.equal(authorize.origin + authorize.pathname, 'https://identity.example/authorize');
  assert.equal(authorize.searchParams.get('client_id'), 'client-123');
  assert.equal(authorize.searchParams.get('redirect_uri'), 'https://bot.example/careem/callback');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('scope'), 'openid xcma profile offline_access');
  assert.equal(authorize.searchParams.get('resource'), 'https://mcp.example/mcp');

  const r = await t.auth.handleCallback({ code: 'CODE', state });
  assert.equal(r.ok, true);
  assert.deepEqual(done, { ok: true });
  const tokenReq = t.requests.find((x) => x.url.endsWith('/token'));
  const body = new URLSearchParams(String(tokenReq.init.body));
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('client_id'), 'client-123');
  assert.equal(body.has('client_secret'), false);
  const challenge = authorize.searchParams.get('code_challenge');
  assert.equal(base64url(createHash('sha256').update(body.get('code_verifier')).digest()), challenge);

  // tokens are encrypted on disk
  const raw = await readFile(path.join(t.dataDir, 'tokens.json'), 'utf8');
  assert.ok(!raw.includes('AT-1') && !raw.includes('RT-1'));
  assert.equal(await t.auth.getAccessToken('user-7'), 'AT-1');

  // a fresh store with the same key can read it (survives restarts)
  const reopened = new TokenStore({ dataDir: t.dataDir, encryptionKey: t.key });
  assert.equal((await reopened.get('user-7')).access_token, 'AT-1');

  // expired → refresh
  const tok = await t.store.get('user-7');
  await t.store.set('user-7', { ...tok, expires_at: Date.now() - 1 });
  assert.equal(await t.auth.getAccessToken('user-7'), 'AT-2');

  // the state cannot be reused
  assert.equal((await t.auth.handleCallback({ code: 'CODE', state })).ok, false);

  assert.equal(await t.auth.unlink('user-7'), true);
  assert.equal(await t.auth.getAccessToken('user-7'), null);
  assert.ok(t.requests.some((x) => x.url.endsWith('/revoke')));
});

test('failed refresh unlinks the user', async () => {
  const t = await setup({ tokenResponses: [] });
  await t.store.set('u', { access_token: 'old', refresh_token: 'bad', expires_at: Date.now() - 1 });
  assert.equal(await t.auth.getAccessToken('u'), null);
  assert.equal(await t.store.get('u'), null);
});

test('callback web route stores tokens and shows a success page', async () => {
  const t = await setup({ tokenResponses: [{ access_token: 'AT', refresh_token: 'RT', expires_in: 60 }] });
  const server = createWebServer({ auth: t.auth, config: t.config });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const state = new URL(t.auth.startLink('u9')).searchParams.get('s');
    const start = await fetch(`${base}/careem/start?s=${state}`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    assert.match(start.headers.get('location'), /^https:\/\/identity\.example\/authorize\?/);
    const cb = await fetch(`${base}/careem/callback?code=abc&state=${state}`);
    assert.equal(cb.status, 200);
    assert.match(await cb.text(), /Careem account linked/);
    assert.equal((await t.store.get('u9')).access_token, 'AT');
    const expired = await fetch(`${base}/careem/start?s=nope`, { redirect: 'manual' });
    assert.equal(expired.status, 410);
  } finally {
    server.close();
  }
});

test('MCP calls carry the user bearer token; a rejected token asks to relink', async () => {
  const mock = createCareemMock({ requireToken: 'GOOD' });
  const url = await mock.listen();
  try {
    const t = await setup({ mcpUrl: url });
    const mcp = new CareemMcp({ url, auth: t.auth });
    const food = new FoodService(mcp);
    await t.store.set('a', { access_token: 'GOOD', refresh_token: null, expires_at: Date.now() + 3600_000 });
    const addresses = await food.addresses('a');
    assert.equal(addresses.length, 2);
    await t.store.set('b', { access_token: 'WRONG', refresh_token: null, expires_at: Date.now() + 3600_000 });
    await assert.rejects(food.addresses('b'), NotLinkedError);
    await assert.rejects(food.addresses('nobody'), NotLinkedError);
    await mcp.closeAll();
  } finally {
    await mock.close();
  }
});
