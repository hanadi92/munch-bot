import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { VoiceAccess, monthKey } from '../src/voice/access.js';
import { voicePaywall } from '../src/discord/ui.js';
import { fakeInteraction, plain, sandboxApp } from './helpers.js';

const HOME = 'home-guild';
const ROLE = 'voice-role';

async function access(overrides = {}, roles = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'paywall-'));
  const lookups = [];
  const a = new VoiceAccess({
    paywall: { mode: 'paid', guildId: HOME, roleId: ROLE, subscribeUrl: 'https://patreon.com/me', monthlyLimit: 3, freeUserIds: [], ...overrides },
    dataDir,
    fetchRoles: async (guildId, userId) => {
      lookups.push({ guildId, userId });
      return roles[userId] ?? null;
    },
  });
  return { a, dataDir, lookups };
}

test('the bot owner always has voice, with no limit and no role', async () => {
  const { a } = await access();
  a.setOwners(['owner-1']);
  for (let i = 0; i < 10; i++) await a.record('owner-1');
  assert.deepEqual(await a.check('owner-1'), { ok: true, unlimited: true, remaining: null });
  assert.equal(await a.used('owner-1'), 0, 'owner usage is not counted');
});

test('VOICE_FREE_USER_IDS works the same way', async () => {
  const { a } = await access({ freeUserIds: ['friend'] });
  assert.equal((await a.check('friend')).ok, true);
});

test('subscribers need the role in YOUR server; others are asked to subscribe', async () => {
  const { a, lookups } = await access({}, { sub: ['x', ROLE], other: ['x'] });
  assert.deepEqual(await a.check('sub'), { ok: true, unlimited: false, remaining: 3 });
  assert.deepEqual(await a.check('other'), { ok: false, reason: 'subscribe' });
  assert.deepEqual(await a.check('stranger'), { ok: false, reason: 'subscribe' });
  assert.ok(lookups.every((l) => l.guildId === HOME), 'roles are only read from the home server');
});

test('monthly cap, saved to disk', async () => {
  const { a, dataDir } = await access({}, { sub: [ROLE] });
  for (let i = 0; i < 3; i++) await a.record('sub');
  assert.deepEqual(await a.check('sub'), { ok: false, reason: 'limit', limit: 3 });
  const saved = JSON.parse(await readFile(path.join(dataDir, 'voice-usage.json'), 'utf8'));
  assert.equal(saved[monthKey()].sub, 3);
  const reopened = new VoiceAccess({ paywall: a.cfg, dataDir, fetchRoles: async () => [ROLE] });
  assert.equal((await reopened.check('sub')).ok, false);
});

test('open mode lets everyone in, still capped', async () => {
  const { a } = await access({ mode: 'open', guildId: '', roleId: '' });
  assert.equal((await a.check('anyone')).ok, true);
});

test('paywall message: subscribe button, limit message, text ordering stays free', () => {
  const sub = plain(voicePaywall({ ok: false, reason: 'subscribe' }, { subscribeUrl: 'https://patreon.com/me' }));
  assert.match(sub.content, /for subscribers/);
  assert.match(sub.content, /\/order/);
  assert.equal(sub.components[0].components[0].url, 'https://patreon.com/me');
  const lim = plain(voicePaywall({ ok: false, reason: 'limit', limit: 60 }, {}));
  assert.match(lim.content, /all 60 voice orders/);
  assert.equal(lim.components.length, 0);
});

test('/voiceorder refuses a non-subscriber before joining the call', async () => {
  const t = await sandboxApp({ llm: { apiKey: 'a' }, stt: { apiKey: 'b' }, tts: { provider: 'piper', piper: { voiceAr: '/v/ar.onnx' } }, paywall: { mode: 'paid', guildId: HOME, roleId: ROLE, subscribeUrl: 'https://patreon.com/me' } });
  try {
    const i = fakeInteraction({ command: 'voiceorder', userId: 'not-a-sub' });
    i.member = { voice: { channel: { id: 'c', name: 'General', joinable: true, guild: { id: 'g1' } } } };
    await t.app.voice.start(i);
    assert.match(i.last().content, /for subscribers/);
    assert.equal(t.app.voice.calls.size, 0);
  } finally {
    await t.close();
  }
});
