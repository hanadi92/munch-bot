import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createCareemMock } from '../src/mock/careemMock.js';
import { buildApp } from '../src/index.js';

export async function sandboxApp(overrides = {}) {
  const mock = createCareemMock();
  const url = await mock.listen();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'bot-test-'));
  const config = loadConfig({
    discord: { token: 'x', appId: '1' },
    careem: { authMode: 'none', mcpUrl: url },
    storage: { dataDir, encryptionKey: '' },
    ...overrides,
  });
  const app = buildApp(config);
  return {
    mock,
    config,
    app,
    async close() {
      await app.mcp.closeAll();
      await mock.close();
    },
  };
}

/** Serializes a reply payload (builders included) into plain JSON for assertions. */
export function plain(payload) {
  return JSON.parse(
    JSON.stringify({
      content: payload.content,
      embeds: (payload.embeds || []).map((e) => (e.toJSON ? e.toJSON() : e)),
      components: (payload.components || []).map((c) => (c.toJSON ? c.toJSON() : c)),
      flags: payload.flags,
    }),
  );
}

export function selectOptions(payload, i = 0) {
  return plain(payload).components[i].components[0].options;
}

export function customIds(payload) {
  return plain(payload).components.flatMap((r) => r.components.map((c) => c.custom_id).filter(Boolean));
}

/** Minimal stand-in for a discord.js interaction; records every reply. */
export function fakeInteraction({ userId = 'u1', command, options = {}, customId, values, guildId = 'g1' } = {}) {
  const log = [];
  const it = {
    log,
    user: { id: userId, username: 'tester', send: async (p) => log.push({ type: 'dm', payload: p }) },
    guildId,
    commandName: command,
    customId,
    values,
    deferred: false,
    replied: false,
    options: { getString: (name) => options[name] ?? null },
    isStringSelectMenu: () => Array.isArray(values),
    isButton: () => Boolean(customId) && !Array.isArray(values),
    async reply(p) {
      it.replied = true;
      log.push({ type: 'reply', payload: p });
    },
    async deferReply(p) {
      it.deferred = true;
      log.push({ type: 'deferReply', payload: p });
    },
    async deferUpdate() {
      it.deferred = true;
      log.push({ type: 'deferUpdate' });
    },
    async update(p) {
      it.replied = true;
      log.push({ type: 'update', payload: p });
    },
    async editReply(p) {
      log.push({ type: 'editReply', payload: p });
    },
    async followUp(p) {
      log.push({ type: 'followUp', payload: p });
    },
    last() {
      return [...log].reverse().find((e) => e.payload)?.payload;
    },
  };
  return it;
}
