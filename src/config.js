// Central configuration, read from environment variables (see .env.example).

const env = process.env;

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function trimSlash(url) {
  return url ? url.replace(/\/+$/, '') : url;
}

export function loadConfig(overrides = {}) {
  const cfg = {
    discord: {
      token: env.DISCORD_TOKEN || '',
      appId: env.DISCORD_APP_ID || '',
      guildId: env.DISCORD_GUILD_ID || '',
      registerOnStart: bool(env.REGISTER_COMMANDS_ON_START, true),
    },
    careem: {
      // "oauth" for production; "none" for the local sandbox or the bundled mock, which need no login.
      authMode: (env.CAREEM_AUTH_MODE || 'oauth').toLowerCase(),
      clientId: env.CAREEM_CLIENT_ID || '',
      mcpUrl: env.CAREEM_MCP_URL || 'https://mcp.careemapis.com/mcp',
      identityUrl: trimSlash(env.CAREEM_IDENTITY_URL || 'https://identity.careem.com'),
      scopes: env.CAREEM_SCOPES || 'openid xcma profile offline_access',
      sendResource: bool(env.CAREEM_SEND_RESOURCE, true),
    },
    web: {
      port: Number(env.PORT || 3000),
      publicBaseUrl: trimSlash(env.PUBLIC_BASE_URL || 'http://localhost:3000'),
      callbackPath: '/careem/callback',
      startPath: '/careem/start',
    },
    storage: {
      dataDir: env.DATA_DIR || './data',
      encryptionKey: env.TOKEN_ENCRYPTION_KEY || '',
    },
    llm: llmConfig(),
    stt: {
      provider: (env.STT_PROVIDER || 'openai').toLowerCase(),
      apiKey: env.STT_API_KEY || env.OPENAI_API_KEY || '',
      baseUrl: trimSlash(env.STT_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1'),
      model: env.STT_MODEL || 'gpt-transcribe',
      language: env.STT_LANGUAGE || '',
    },
    tts: {
      provider: (env.TTS_PROVIDER || 'openai-realtime').toLowerCase(),
      realtime: {
        url: trimSlash(env.TTS_REALTIME_URL || 'wss://api.openai.com/v1/realtime'),
        model: env.TTS_REALTIME_MODEL || 'gpt-realtime-2.1-mini',
        voice: env.TTS_REALTIME_VOICE || 'marin',
        apiKey: env.TTS_API_KEY || env.OPENAI_API_KEY || '',
      },
      piper: {
        command: env.PIPER_COMMAND || 'piper',
        voiceAr: env.PIPER_VOICE_AR || '',
        voiceEn: env.PIPER_VOICE_EN || '',
      },
      apiKey: env.TTS_API_KEY || env.OPENAI_API_KEY || '',
      baseUrl: trimSlash(env.TTS_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1'),
      model: env.TTS_MODEL || '',
      voice: env.TTS_VOICE || 'alloy',
      command: env.TTS_COMMAND || '',
    },
    voice: {
      silenceMs: Number(env.VOICE_SILENCE_MS || 1100),
      idleTimeoutMs: Number(env.VOICE_IDLE_TIMEOUT_MS || 180000),
    },
    paywall: {
      // "paid": voice needs the subscriber role in your server. "open": voice for everyone (still capped).
      mode: (env.VOICE_ACCESS || 'paid').toLowerCase(),
      guildId: env.PAYWALL_GUILD_ID || '',
      roleId: env.PAYWALL_ROLE_ID || '',
      subscribeUrl: env.SUBSCRIBE_URL || '',
      monthlyLimit: Number(env.VOICE_MONTHLY_LIMIT ?? 60),
      freeUserIds: (env.VOICE_FREE_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
    },
    rateLimit: {
      // Careem does not publish its limits: these are conservative guesses. 0 turns a limit off.
      userPerMinute: Number(env.RATE_LIMIT_USER_PER_MIN ?? 20),
      globalPerMinute: Number(env.RATE_LIMIT_GLOBAL_PER_MIN ?? 200),
      concurrency: Number(env.RATE_LIMIT_CONCURRENCY ?? 10),
      maxWaitMs: Number(env.RATE_LIMIT_MAX_WAIT_MS ?? 5000),
      cacheTtlMs: Number(env.CACHE_TTL_MS ?? 60_000),
      orderCooldownMs: Number(env.ORDER_COOLDOWN_MS ?? 5000),
      retryAfterMs: Number(env.CAREEM_RETRY_AFTER_MS ?? 2000),
      maxRetryAfterMs: Number(env.CAREEM_MAX_RETRY_AFTER_MS ?? 10_000),
    },
    order: {
      sessionTtlMs: Number(env.ORDER_SESSION_TTL_MS || 30 * 60 * 1000),
    },
  };
  return deepMerge(cfg, overrides);
}

function llmConfig() {
  const provider = (env.LLM_PROVIDER || 'anthropic').toLowerCase();
  if (provider === 'anthropic') {
    return {
      provider,
      apiKey: env.LLM_API_KEY || env.ANTHROPIC_API_KEY || '',
      baseUrl: trimSlash(env.LLM_BASE_URL || env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'),
      model: env.LLM_MODEL || 'claude-haiku-5-5',
    };
  }
  return {
    provider,
    apiKey: env.LLM_API_KEY || '',
    baseUrl: trimSlash(env.LLM_BASE_URL || 'https://api.openai.com/v1'),
    model: env.LLM_MODEL || '',
  };
}

// Hosted APIs need a key; a server you run yourself (Ollama, whisper.cpp, Kokoro...) usually does not.
const isHosted = (url) => /api\.(openai|anthropic|groq)\.com|openrouter\.ai|together\.xyz|mistral\.ai|deepseek\.com/.test(url || '');

/** What voice ordering still needs, in plain words. Empty = ready. */
export function voiceMissing(cfg) {
  const missing = [];
  const { llm, stt, tts } = cfg;
  if (!llm.model) missing.push('LLM_MODEL');
  if (!llm.apiKey && (llm.provider === 'anthropic' || isHosted(llm.baseUrl))) missing.push(llm.provider === 'anthropic' ? 'ANTHROPIC_API_KEY (or LLM_API_KEY)' : 'LLM_API_KEY');
  if (stt.provider === 'openai' && !stt.apiKey && isHosted(stt.baseUrl)) missing.push('OPENAI_API_KEY (or STT_API_KEY)');
  if (stt.provider === 'whisper-cpp' && isHosted(stt.baseUrl)) missing.push('STT_BASE_URL (your whisper.cpp server)');
  if (tts.provider === 'openai-realtime' && !tts.realtime.apiKey) missing.push('OPENAI_API_KEY (or TTS_API_KEY)');
  if (tts.provider === 'piper' && !tts.piper.voiceAr && !tts.piper.voiceEn) missing.push('PIPER_VOICE_AR / PIPER_VOICE_EN');
  if (tts.provider === 'openai') {
    if (!tts.model) missing.push('TTS_MODEL');
    if (!tts.apiKey && isHosted(tts.baseUrl)) missing.push('OPENAI_API_KEY (or TTS_API_KEY)');
  }
  if (tts.provider === 'command' && !tts.command) missing.push('TTS_COMMAND');
  return missing;
}

export function voiceEnabled(cfg) {
  return voiceMissing(cfg).length === 0;
}

/** Returns a list of human-readable problems that stop the bot from starting. */
export function validateConfig(cfg) {
  const problems = [];
  if (!cfg.discord.token) problems.push('DISCORD_TOKEN is missing');
  if (!cfg.discord.appId) problems.push('DISCORD_APP_ID is missing');
  if (!['anthropic', 'openai-compatible'].includes(cfg.llm.provider)) problems.push('LLM_PROVIDER must be "anthropic" or "openai-compatible"');
  if (!['openai', 'whisper-cpp'].includes(cfg.stt.provider)) problems.push('STT_PROVIDER must be "openai" or "whisper-cpp"');
  if (!['openai-realtime', 'piper', 'openai', 'command'].includes(cfg.tts.provider)) problems.push('TTS_PROVIDER must be "openai-realtime", "piper", "openai" or "command"');
  for (const [k, v] of Object.entries(cfg.rateLimit)) {
    if (!Number.isFinite(v) || v < 0) problems.push(`rate limit setting ${k} must be a number, 0 or more`);
  }
  if (!['paid', 'open'].includes(cfg.paywall.mode)) problems.push('VOICE_ACCESS must be "paid" or "open"');
  if (!Number.isFinite(cfg.paywall.monthlyLimit) || cfg.paywall.monthlyLimit < 0) problems.push('VOICE_MONTHLY_LIMIT must be 0 (no limit) or more');
  if (!['oauth', 'none'].includes(cfg.careem.authMode)) problems.push('CAREEM_AUTH_MODE must be "oauth" or "none"');
  if (cfg.careem.authMode === 'oauth') {
    if (!cfg.careem.clientId) problems.push('CAREEM_CLIENT_ID is missing (request one at builders.careem.com)');
    if (!/^https:\/\//.test(cfg.web.publicBaseUrl)) problems.push('PUBLIC_BASE_URL must be an https:// URL that Careem can redirect to');
    const key = cfg.storage.encryptionKey ? Buffer.from(cfg.storage.encryptionKey, 'base64') : null;
    if (!key || key.length !== 32) problems.push('TOKEN_ENCRYPTION_KEY must be 32 bytes, base64 (run: npm run gen-key)');
  }
  return problems;
}

function deepMerge(base, extra) {
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object') deepMerge(base[k], v);
    else base[k] = v;
  }
  return base;
}
