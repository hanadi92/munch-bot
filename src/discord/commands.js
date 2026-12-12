import { REST, Routes, SlashCommandBuilder } from 'discord.js';

export const commands = [
  new SlashCommandBuilder().setName('link').setDescription('Link your Careem account (once)'),
  new SlashCommandBuilder().setName('unlink').setDescription('Unlink your Careem account and delete its tokens'),
  new SlashCommandBuilder()
    .setName('order')
    .setDescription('Order food from a restaurant on Careem')
    .addStringOption((o) => o.setName('what').setDescription('Dish or restaurant, e.g. pepperoni pizza').setRequired(true).setMaxLength(100)),
  new SlashCommandBuilder().setName('voiceorder').setDescription('Order food by talking to the bot in your voice channel'),
  new SlashCommandBuilder().setName('status').setDescription('Track your food orders on the way'),
].map((c) => c.setDMPermission(false).toJSON());

/** Registers commands in one server (instant) when guildId is set, otherwise globally (can take up to an hour). */
export async function registerCommands({ token, appId, guildId }) {
  const rest = new REST({ version: '10' }).setToken(token);
  const route = guildId ? Routes.applicationGuildCommands(appId, guildId) : Routes.applicationCommands(appId);
  await rest.put(route, { body: commands });
  return { scope: guildId ? `server ${guildId}` : 'global', count: commands.length };
}

/**
 * Global mode only: deletes old per-server copies left over from testing with DISCORD_GUILD_ID,
 * so each command shows once. Servers without per-server commands are left alone.
 */
export async function clearGuildCommands({ token, appId, guildIds, rest = new REST({ version: '10' }).setToken(token) }) {
  const cleared = [];
  for (const guildId of guildIds) {
    const route = Routes.applicationGuildCommands(appId, guildId);
    const existing = await rest.get(route);
    if (Array.isArray(existing) && existing.length) {
      await rest.put(route, { body: [] });
      cleared.push(guildId);
    }
  }
  return cleared;
}
