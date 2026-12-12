# Munch: a Discord bot for food delivery

[![Test and publish image](https://github.com/hanadi92/munch-bot/actions/workflows/image.yml/badge.svg)](https://github.com/hanadi92/munch-bot/actions/workflows/image.yml)
[![Landing page](https://github.com/hanadi92/munch-bot/actions/workflows/pages.yml/badge.svg)](https://hanadi92.github.io/munch-bot/)

Order restaurant food on Careem without leaving Discord: type `/order pizza`, or run `/voiceorder` and talk to the bot in your voice channel. Each friend orders on their own Careem account. Nothing is placed until that person taps **Place order** on a summary only they can see.

Website: [hanadi92.github.io/munch-bot](https://hanadi92.github.io/munch-bot/). Not affiliated with Careem.

## What's built

| Area | Status |
| --- | --- |
| `/link`, `/unlink`: per-user Careem login (OAuth 2.0 + PKCE, no client secret) | Built, tested with a fake Careem Identity |
| `/order <dish>`: search, pick dish, size/toppings, add more, remove, private summary, Place order | Built, tested end to end against the bundled mock |
| `/status`: live tracking of food orders on the way | Built, tested against the mock |
| `/voiceorder`: bot joins the call, listens only to you, an AI model runs the conversation, summary appears on your screen | Built; conversation logic tested; **live audio untested** (needs real Discord) |
| Swappable AI, speech-to-text and voice providers (default: Claude Haiku, gpt-transcribe, gpt-realtime-2.1-mini) | Built; adapters tested against stand-ins; **not tested against the real OpenAI realtime API** |
| Safety: order placed at most once, no retry after a timeout, price re-checked before checkout, buttons only work for their owner | Built and tested |
| Encrypted token storage (AES-256-GCM) | Built and tested |
| Rate limiting toward Careem: per user, bot-wide, parallel cap, 60 s cache, `/order` cooldown, back-off on "too many requests" | Built and tested |
| Voice paywall: Patreon role in your server, monthly cap, free for the bot owner | Built and tested |
| Docker + optional HTTPS (Caddy) | Built; run locally with Colima |
| Image on GitHub Packages (amd64 + arm64), k3s manifests, landing page on GitHub Pages | Built; manifests not yet applied to a cluster |

Out of scope: groceries (Quik), shops, Box, rides, AskCareem, one person paying for a group.

## Fill these in

Copy `.env.example` to `.env`, then:

| Setting | Where to get it | Needed for |
| --- | --- | --- |
| `DISCORD_TOKEN` | [Developer Portal](https://discord.com/developers/applications) → your app → Bot → Reset Token | Everything |
| `DISCORD_APP_ID` | Developer Portal → General Information → Application ID | Everything |
| `DISCORD_GUILD_ID` | Discord → right-click your server → Copy Server ID (turn on Developer Mode) | Instant command updates (optional) |
| `CAREEM_CLIENT_ID` | [builders.careem.com/request-access](https://builders.careem.com/request-access) | Real Careem orders |
| `PUBLIC_BASE_URL` | Your HTTPS domain, e.g. `https://bot.example.com` | Careem login callback |
| `TOKEN_ENCRYPTION_KEY` | `npm run gen-key` | Storing Careem logins |
| `ANTHROPIC_API_KEY` | [console.anthropic.com](https://console.anthropic.com) | Voice: the AI conversation (default provider) |
| `OPENAI_API_KEY` | [platform.openai.com](https://platform.openai.com) | Voice: speech-to-text and the bot's voice (default providers) |

When you request the Careem client ID, register this callback URL: **`<PUBLIC_BASE_URL>/careem/callback`**.

## Swapping AI providers

Each part of voice ordering is a setting in `.env`. No code changes are needed to switch.

| Part | Default | Other choices |
| --- | --- | --- |
| AI conversation (`LLM_PROVIDER`) | `anthropic`, model `claude-haiku-5-5` | `openai-compatible`: OpenAI, OpenRouter, Groq, Mistral, DeepSeek, or a local Ollama / LM Studio / vLLM (set `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`) |
| Speech-to-text (`STT_PROVIDER`) | `openai`, model `gpt-transcribe` | Any OpenAI-compatible API via `STT_BASE_URL` (Groq, a local Speaches server), or `whisper-cpp` for a local whisper.cpp server |
| Bot's voice (`TTS_PROVIDER`) | `openai-realtime`, model `gpt-realtime-2.1-mini` (OpenAI's replacement for its retired speech models) | `piper` (self-hosted; build with `INSTALL_PIPER=true`), `openai` for any `/audio/speech` API, or `command` for any program that turns text into a WAV |

With the defaults you need only `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`. A fully local setup (Ollama + whisper.cpp + Piper) needs no keys. The model must support tool calling. On start, the log line `[voice] enabled: …` shows what is in use, or names what is missing.

To add a new kind of provider, add an adapter in `src/ai/llm.js` or `src/ai/speech.js`; nothing else changes.

## Discord app setup

1. Developer Portal → New Application → Bot. No privileged intents are needed.
2. OAuth2 → URL Generator → scopes `bot` and `applications.commands`; bot permissions **Connect**, **Speak**, **Use Voice Activity**. Open the URL to invite the bot.
3. Commands register automatically on start (`REGISTER_COMMANDS_ON_START=true`), or run `npm run register`.

## Voice paywall (Patreon)

Text ordering is free for everyone. Voice ordering needs a subscription, except for you.

| Who | Voice access |
| --- | --- |
| You (the Discord account that owns the bot in the Developer Portal) | Free, unlimited, automatic. No setting needed |
| Accounts in `VOICE_FREE_USER_IDS` | Free, unlimited |
| Patreon subscribers | Need the subscriber role in **your** server; `VOICE_MONTHLY_LIMIT` per month (default 60) |
| Everyone else | Sees a Subscribe button and can still order by text |

Setup:

1. Create a Patreon page and a paid tier (e.g. $2.99/month). In Patreon → Settings → Apps, connect Discord and pick your server.
2. In your server, create a role such as **Voice**, and tell Patreon to give it to that tier. Patreon adds and removes the role automatically.
3. Put your server ID in `PAYWALL_GUILD_ID`, the role ID in `PAYWALL_ROLE_ID`, and your Patreon link in `SUBSCRIBE_URL`.
4. Keep the bot in your server. Subscribers must be members of it; the role is only checked there, so admins of other servers cannot grant themselves voice.

Usage counts are stored in `data/voice-usage.json` and reset each month.

## Run it

**Try it first with the mock (no Careem account, no real orders):**

```bash
npm install
npm run mock                     # terminal 1: Careem stand-in on :8787
CAREEM_AUTH_MODE=none CAREEM_MCP_URL=http://127.0.0.1:8787/mcp npm start   # terminal 2
```

Or with Docker/Colima: `docker compose -f docker-compose.yml -f docker-compose.sandbox.yml up --build`

**Production:**

```bash
docker compose up -d --build                                  # bot on :3000, behind your own HTTPS
DOMAIN=bot.example.com docker compose --profile https up -d --build   # or let Caddy handle HTTPS
```

Without Docker: `npm ci --omit=dev && npm start` (Node.js 22.12 or later). Logins are kept in `./data`; back it up together with `TOKEN_ENCRYPTION_KEY`.

**k3s:** see [Deploy on k3s with Helm](#deploy-on-k3s-with-helm).

**Tests:** `npm test` (42 tests: OAuth, token store, ordering flow, place-once rules, voice agent, audio, paywall, AI providers, rate limits).

## Deploy on k3s with Helm

The chart in `deploy/helm/munch-bot` creates a Deployment (one replica), a Service, an Ingress with a cert-manager certificate (issuer `letsencrypt` by default), and a `local-path` volume for logins. Each push to `main` that changes the chart publishes it to `oci://ghcr.io/hanadi92/charts/munch-bot`.

Settings are split in two: **tokens and keys** go in a Secret, **everything else** (app ID, client ID, models, paywall IDs, rate limits) goes in the chart's `env` values. Changing a setting is then a normal upgrade, with no secret to redo. The chart refuses to render if a token or key is put in `env`.

1. Create the namespace and a Secret with only the tokens and keys:
   ```
   kubectl create namespace munch-bot
   kubectl -n munch-bot create secret generic munch-bot-secrets \
     --from-literal=DISCORD_TOKEN=... --from-literal=TOKEN_ENCRYPTION_KEY=... \
     --from-literal=ANTHROPIC_API_KEY=... --from-literal=OPENAI_API_KEY=...
   ```
2. Install (or upgrade) the chart with the plain settings:
   ```
   helm upgrade --install munch-bot oci://ghcr.io/hanadi92/charts/munch-bot -n munch-bot \
     --set ingress.host=bot.example.com --set secret.existingSecret=munch-bot-secrets \
     --set env.DISCORD_APP_ID=... --set env.CAREEM_CLIENT_ID=...
   ```
   From a checkout, use `./deploy/helm/munch-bot` in place of the `oci://` address.
3. Register `https://bot.example.com/careem/callback` with Careem. `PUBLIC_BASE_URL` is set from `ingress.host`.

| Value | Default | What it does |
| --- | --- | --- |
| `ingress.host` | `bot.example.com` | Your domain; also sets `PUBLIC_BASE_URL` |
| `ingress.clusterIssuer` | `letsencrypt` | cert-manager issuer for the HTTPS certificate |
| `ingress.className` | `traefik` | k3s's built-in ingress |
| `env` | port, data folder, `oauth`, `paid` | Plain settings (any name from `.env.example` except tokens and keys); empty ones are left out |
| `secret.existingSecret` | empty | Name of a Secret holding the tokens and keys |
| `secret.values` | empty | Or let the chart create the Secret from these values |
| `persistence.storageClassName` | `local-path` | Volume for logins and voice usage; kept if the release is uninstalled |
| `image.tag` | `latest` | Pin a tag such as `sha-bb11702` for repeatable deploys |

Updates: `kubectl -n munch-bot rollout restart deploy/munch-bot` pulls the newest `latest` image.

## Deploy on k3s without Helm

Every push to `main` tests the code and publishes `ghcr.io/hanadi92/munch-bot:latest` (amd64 and arm64). The manifests in `deploy/k3s/` run it as one replica with a volume for logins.

1. Install cert-manager once, set your email in `deploy/k3s/cluster-issuer.yaml`, then `kubectl apply -f deploy/k3s/cluster-issuer.yaml`.
2. Replace `bot.example.com` in `deploy/k3s/ingress.yaml` with your domain, and point its DNS at the server.
3. `kubectl apply -f deploy/k3s/namespace.yaml`
4. Create the settings from your `.env` (set `PUBLIC_BASE_URL` to `https://<your domain>` first):
   `kubectl -n munch-bot create secret generic munch-bot-env --from-env-file=.env`
5. `kubectl apply -k deploy/k3s`
6. Update to a new image: `kubectl -n munch-bot rollout restart deployment/munch-bot`

Logs: `kubectl -n munch-bot logs -f deployment/munch-bot`. Keep `replicas: 1`: sessions and voice calls live in one process.

## Landing page

`site/` is published to GitHub Pages on every change. Before sharing it, replace `YOUR_APP_ID` (your Discord Application ID) and `YOUR_PAGE` (your Patreon page) in `site/index.html`.

## How an order flows

```
/order pizza ─► address (if several) ─► pick dish ─► size / toppings ─► private summary ─► Place order ─► order number ─► /status
/voiceorder ─► bot joins call ─► "What would you like?" ─► talk ─► summary on your screen ─► Place order ─► bot says ETA, leaves
```

| Rule | Why |
| --- | --- |
| All menus and summaries are ephemeral (only you see them) | Address and total stay private |
| Voice: only the person who ran `/voiceorder` is heard | Friends can keep talking |
| Voice never says the address or card aloud; the agent cannot place orders | A misheard word can't spend money |
| Total is re-priced right before checkout; if it changed you confirm again | Careem rejects stale totals (409) |
| Checkout is never retried after a timeout; the order is locked until you check `/status` | Avoids double orders |
| Careem calls are rate limited per user and bot-wide, menus are cached for 60 s, and a "too many requests" answer is waited out once for reads only | Keeps load on Careem's MCP server low; Careem's real limits are unpublished, so all numbers are settings |
| One restaurant per order | Careem baskets are per restaurant |
| Summary goes to a DM if a voice order runs past Discord's 15-minute reply window | Interaction tokens expire |

## Project layout

| Path | What it does |
| --- | --- |
| `src/careem/oauth.js` | Careem Identity login, PKCE, refresh, revoke |
| `src/careem/tokenStore.js` | Encrypted per-user token file |
| `src/careem/mcpClient.js` | MCP connection per user; retry and auth rules |
| `src/careem/limiter.js` | Rate limits, cache and cooldowns for Careem calls |
| `src/careem/food.js` | Restaurant tools: search, menu, options, cart, checkout, tracking |
| `src/order/engine.js` | Order sessions and the place-once logic |
| `src/discord/` | Slash commands, buttons, menus |
| `src/ai/` | Swappable providers: AI model (`llm.js`), speech-to-text and voice (`speech.js`) |
| `src/voice/` | Voice channel audio, ordering conversation, paywall |
| `src/mock/careemMock.js` | Local Careem stand-in used by `npm run mock` and the tests |

## Known gaps

- Response fields follow Careem's published sandbox spec. Real responses may differ slightly; check the first real order's logs.
- Voice audio (joining, hearing, speaking) has not run against real Discord yet. Test it on your server first.
- Careem's published sandbox (builders.careem.com/docs/sandbox) is a separate spec you build yourself; this bot also works against it with `CAREEM_AUTH_MODE=none`.
- Restaurant ordering in Jordan via Careem MCP is not confirmed by Careem's docs.

## License

[AGPL-3.0](LICENSE). If you run a modified copy as a service, you must publish your changes.
