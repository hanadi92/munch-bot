// Entry point: Discord client + Careem integration + login web server.
import { pathToFileURL } from 'node:url';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { loadConfig, validateConfig, voiceEnabled, voiceMissing } from './config.js';
import { TokenStore } from './careem/tokenStore.js';
import { CareemAuth } from './careem/oauth.js';
import { CareemMcp } from './careem/mcpClient.js';
import { Cooldown, RateLimiter, TtlCache } from './careem/limiter.js';
import { FoodService } from './careem/food.js';
import { OrderEngine } from './order/engine.js';
import { TextFlow } from './discord/textFlow.js';
import { clearGuildCommands, registerCommands } from './discord/commands.js';
import { createWebServer } from './web/server.js';
import { VoiceFlow } from './voice/voiceFlow.js';
import { createStt, createTts } from './ai/speech.js';
import { createLlm } from './ai/llm.js';
import { VoiceAccess } from './voice/access.js';

export function buildApp(config) {
  const tokenStore = new TokenStore(config.storage);
  const auth = new CareemAuth({ config, tokenStore });
  const rl = config.rateLimit;
  const mcp = new CareemMcp({
    url: config.careem.mcpUrl,
    auth,
    limiter: new RateLimiter(rl),
    cache: new TtlCache({ ttlMs: rl.cacheTtlMs }),
    backoff: { defaultRetryMs: rl.retryAfterMs, maxRetryMs: rl.maxRetryAfterMs },
  });
  const cooldown = new Cooldown({ ms: rl.orderCooldownMs });
  const food = new FoodService(mcp);
  const engine = new OrderEngine({ food, ttlMs: config.order.sessionTtlMs });
  const text = new TextFlow({ engine, food, auth, config, mcp, cooldown });
  const access = new VoiceAccess({ paywall: config.paywall, dataDir: config.storage.dataDir, fetchRoles });
  const voice = new VoiceFlow({ engine, food, auth, config, access, cooldown, llm: createLlm(config.llm), stt: createStt(config.stt), tts: createTts(config.tts) });
  return { tokenStore, auth, mcp, food, engine, text, voice, access };
}

let discordClient = null;

/** Role ids the user has in a server, or null when they are not a member. Uses a direct member lookup (no privileged intent). */
async function fetchRoles(guildId, userId) {
  if (!discordClient) return null;
  const guild = await discordClient.guilds.fetch(guildId);
  try {
    const member = await guild.members.fetch({ user: userId, force: true });
    return [...member.roles.cache.keys()];
  } catch (err) {
    if (err.code === 10007 || err.code === 10013) return null; // unknown member / user
    throw err;
  }
}

/** The Discord account(s) that own the bot get voice for free, with no monthly limit. */
async function ownerIds(client) {
  const app = await client.application.fetch();
  const owner = app.owner;
  if (!owner) return [];
  if (owner.members) return [...owner.members.keys()]; // a developer team
  return [owner.id];
}

async function main() {
  const config = loadConfig();
  const problems = validateConfig(config);
  if (problems.length) {
    console.error('Cannot start. Fix these settings in .env:\n- ' + problems.join('\n- '));
    process.exit(1);
  }
  const app = buildApp(config);

  const web = createWebServer({ auth: app.auth, config });
  web.listen(config.web.port, () => console.log(`[web] listening on :${config.web.port} (callback ${app.auth.redirectUri})`));

  if (config.discord.registerOnStart) {
    const r = await registerCommands(config.discord);
    console.log(`[discord] registered ${r.count} commands (${r.scope})`);
  }

  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
  discordClient = client;

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isChatInputCommand()) {
        switch (interaction.commandName) {
          case 'link':
            return await app.text.link(interaction);
          case 'unlink':
            return await app.text.unlink(interaction);
          case 'order':
            return await app.text.order(interaction);
          case 'status':
            return await app.text.status(interaction);
          case 'voiceorder':
            return await app.voice.start(interaction);
          default:
            return;
        }
      }
      if (interaction.isButton() || interaction.isStringSelectMenu()) await app.text.component(interaction);
    } catch (err) {
      console.error('[discord] interaction failed', err);
    }
  });

  client.once(Events.ClientReady, async (c) => {
    console.log(`[discord] logged in as ${c.user.tag}`);
    if (config.discord.registerOnStart && !config.discord.guildId) {
      try {
        const cleared = await clearGuildCommands({ ...config.discord, guildIds: [...c.guilds.cache.keys()] });
        if (cleared.length) console.log(`[discord] removed old per-server commands in ${cleared.length} server(s)`);
      } catch (err) {
        console.warn(`[discord] could not remove old per-server commands: ${err.message}`);
      }
    }
    try {
      const ids = await ownerIds(c);
      app.access.setOwners(ids);
      console.log(`[paywall] free voice for the bot owner: ${ids.join(', ') || 'none found'}`);
    } catch (err) {
      console.warn(`[paywall] could not read the bot owner: ${err.message}. Set VOICE_FREE_USER_IDS instead.`);
    }
    const pw = config.paywall;
    if (pw.mode === 'paid' && (!pw.guildId || !pw.roleId)) {
      console.warn('[paywall] PAYWALL_GUILD_ID / PAYWALL_ROLE_ID not set: only the owner and VOICE_FREE_USER_IDS can use voice.');
    } else {
      console.log(`[paywall] voice: ${pw.mode === 'open' ? 'open to everyone' : `subscribers with role ${pw.roleId} in server ${pw.guildId}`}, ${pw.monthlyLimit || 'unlimited'} per month`);
    }
    console.log(`[careem] mode: ${config.careem.authMode === 'none' ? `sandbox (no login) at ${config.careem.mcpUrl}` : 'production OAuth'}`);
    console.log(
      voiceEnabled(config)
        ? `[voice] enabled: AI ${config.llm.provider}/${config.llm.model}, speech-to-text ${config.stt.provider}/${config.stt.model}, voice ${config.tts.provider}`
        : `[voice] disabled, missing: ${voiceMissing(config).join(', ')}`,
    );
  });

  const shutdown = async () => {
    console.log('Shutting down…');
    await app.mcp.closeAll();
    await client.destroy();
    web.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await client.login(config.discord.token);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
