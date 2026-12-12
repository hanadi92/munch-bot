import test from 'node:test';
import assert from 'node:assert/strict';
import { clearGuildCommands } from '../src/discord/commands.js';

test('clearGuildCommands empties only servers that still have per-server commands', async () => {
  const state = { g1: [{ name: 'order' }], g2: [] };
  const puts = [];
  const rest = {
    get: async (route) => state[route.split('/')[4]],
    put: async (route, { body }) => puts.push([route.split('/')[4], body]),
  };
  const cleared = await clearGuildCommands({ appId: 'app', guildIds: ['g1', 'g2'], rest });
  assert.deepEqual(cleared, ['g1']);
  assert.deepEqual(puts, [['g1', []]]);
});
