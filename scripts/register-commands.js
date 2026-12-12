// Registers the slash commands. With DISCORD_GUILD_ID set they appear instantly in that server.
import { loadConfig } from '../src/config.js';
import { registerCommands } from '../src/discord/commands.js';

const { discord } = loadConfig();
if (!discord.token || !discord.appId) {
  console.error('Set DISCORD_TOKEN and DISCORD_APP_ID in .env first.');
  process.exit(1);
}
const r = await registerCommands(discord);
console.log(`Registered ${r.count} commands (${r.scope}).`);
