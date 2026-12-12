// /voiceorder: the bot joins the caller's voice channel, listens only to that person,
// talks them through the order, then puts the summary with the Place order button on their screen.
import {
  AudioPlayerStatus,
  EndBehaviorType,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import { MessageFlags } from 'discord.js';
import prism from 'prism-media';
import { voiceEnabled } from '../config.js';
import { OrderAgent } from './agent.js';
import { Readable } from 'node:stream';
import { pcmSeconds, pcmStereoToMonoWav, toDiscordPcm } from './audio.js';
import { voiceMissing } from '../config.js';
import * as ui from '../discord/ui.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const INTERACTION_TOKEN_MS = 14 * 60 * 1000; // Discord allows follow-ups for 15 minutes
const MIN_UTTERANCE_S = 0.35;
const MAX_UTTERANCE_S = 30;

export class VoiceFlow {
  /**
   * @param {object} deps
   * @param {import('../order/engine.js').OrderEngine} deps.engine
   * @param {import('../careem/food.js').FoodService} deps.food
   * @param {import('../careem/oauth.js').CareemAuth} deps.auth
   * @param {{ transcribe: Function }} deps.stt speech-to-text provider (src/ai/speech.js)
   * @param {{ synthesize: Function }} deps.tts text-to-speech provider (src/ai/speech.js)
   * @param {{ chat: Function }} deps.llm AI model provider (src/ai/llm.js)
   * @param {ReturnType<import('../config.js').loadConfig>} deps.config
   * @param {import('./access.js').VoiceAccess} deps.access
   */
  constructor({ engine, food, auth, stt, tts, llm, config, access, cooldown = null }) {
    Object.assign(this, { engine, food, auth, stt, tts, llm, config, access, cooldown });
    this.calls = new Map(); // guildId -> VoiceCall
    engine.on('placed', (s, result) => this.callFor(s)?.onPlaced(s, result));
    engine.on('uncertain', (s) => this.callFor(s)?.sayAndLeave('Careem did not confirm the order. Check slash status before trying again.'));
    engine.on('cancelled', (s) => {
      const call = this.callFor(s);
      if (call && !call.endAfterSpeaking) call.sayAndLeave('Order cancelled. Bye!'); // cancelled with the on-screen button
    });
  }

  callFor(session) {
    for (const call of this.calls.values()) if (call.session === session) return call;
    return null;
  }

  async start(interaction) {
    if (!voiceEnabled(this.config)) {
      return interaction.reply({ ...EPHEMERAL, content: `Voice ordering is not set up on this bot yet (missing: ${voiceMissing(this.config).join(', ')}). Use **/order** instead.` });
    }
    const channel = interaction.member?.voice?.channel;
    if (!channel) return interaction.reply({ ...EPHEMERAL, content: 'Join a voice channel first, then run /voiceorder.' });
    if (this.calls.has(interaction.guildId)) {
      return interaction.reply({ ...EPHEMERAL, content: 'I am already taking a voice order in this server. Use **/order** or try again in a minute.' });
    }
    if (!channel.joinable) return interaction.reply({ ...EPHEMERAL, content: 'I do not have permission to join that voice channel.' });
    const wait = this.cooldown?.hit(`voice:${interaction.user.id}`) || 0;
    if (wait) return interaction.reply({ ...EPHEMERAL, content: `Easy there! Try /voiceorder again in ${Math.ceil(wait / 1000)} s.` });

    await interaction.deferReply(EPHEMERAL);
    const userId = interaction.user.id;
    try {
      const access = await this.access.check(userId);
      if (!access.ok) return interaction.editReply(ui.voicePaywall(access, this.config.paywall));
      const left = access.unlimited ? '' : ` (${access.remaining} voice order${access.remaining === 1 ? '' : 's'} left this month)`;
      if (!(await this.auth.isLinked(userId))) return interaction.editReply(ui.text('Link your Careem account first with **/link**.'));
      const session = this.engine.start(userId, { channel: 'voice' });
      session.addresses = await this.food.addresses(userId);
      if (!session.addresses.length) {
        this.engine.end(userId);
        return interaction.editReply(ui.text('You have no saved addresses in Careem. Add one in the Careem app first.'));
      }
      const call = new VoiceCall({ flow: this, interaction, channel, session });
      this.calls.set(interaction.guildId, call);
      if (session.addresses.length === 1) {
        session.loc = session.addresses[0];
        await interaction.editReply(ui.text(`Joining **${channel.name}**. Tell me what you'd like to eat. Only your voice is used for this order.${left}`));
        await call.begin();
      } else {
        // The address is picked on screen (never said aloud); the call starts once it is chosen.
        session.onAddress = async (i) => {
          session.onAddress = null;
          await i.editReply(ui.text(`Delivering to **${session.loc.label}**. Joining **${channel.name}**: tell me what you'd like to eat.${left}`));
          await call.begin();
        };
        await interaction.editReply(ui.addressPicker(userId, session.addresses));
      }
    } catch (err) {
      this.calls.delete(interaction.guildId);
      console.error('[voice] start failed', err);
      await interaction.editReply(ui.text(`Could not start voice ordering: ${err.message}`)).catch(() => {});
    }
  }
}

class VoiceCall {
  constructor({ flow, interaction, channel, session }) {
    Object.assign(this, { flow, interaction, channel, session });
    this.userId = interaction.user.id;
    this.startedAt = Date.now();
    this.busy = false;
    this.closed = false;
    this.connection = null;
    this.player = createAudioPlayer();
    this.agent = new OrderAgent({
      llm: flow.llm,
      engine: flow.engine,
      food: flow.food,
      session,
      onCheckout: (cart) => this.showCheckout(cart),
      onCancel: async () => {
        this.endAfterSpeaking = true;
      },
    });
  }

  async begin() {
    this.connection = joinVoiceChannel({
      channelId: this.channel.id,
      guildId: this.channel.guild.id,
      adapterCreator: this.channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    this.connection.on('stateChange', (_, next) => {
      if (next.status === VoiceConnectionStatus.Destroyed || next.status === VoiceConnectionStatus.Disconnected) this.leave();
    });
    try {
      await entersState(this.connection, VoiceConnectionStatus.Ready, 20_000);
    } catch {
      await this.interaction.editReply(ui.text('Could not connect to the voice channel. Try again, or use **/order**.')).catch(() => {});
      return this.leave();
    }
    this.connection.subscribe(this.player);
    await this.flow.access.record(this.userId).catch((err) => console.warn('[paywall] usage not saved:', err.message));
    this.connection.receiver.speaking.on('start', (uid) => this.onSpeaking(uid));
    this.resetIdle();
    await this.say(this.greeting());
  }

  greeting() {
    const name = this.interaction.member?.displayName || this.interaction.user.globalName || this.interaction.user.username;
    return `Hi ${name}! What would you like to eat?`;
  }

  /** Only the person who ran /voiceorder is heard. Friends talking at the same time are ignored. */
  onSpeaking(uid) {
    if (uid !== this.userId || this.busy || this.closed) return;
    this.busy = true;
    this.capture()
      .then((pcm) => this.process(pcm))
      .catch((err) => console.error('[voice] turn failed', err))
      .finally(() => {
        this.busy = false;
      });
  }

  capture() {
    return new Promise((resolve) => {
      const opus = this.connection.receiver.subscribe(this.userId, {
        end: { behavior: EndBehaviorType.AfterSilence, duration: this.flow.config.voice.silenceMs },
      });
      const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
      const chunks = [];
      let size = 0;
      const max = MAX_UTTERANCE_S * 48000 * 4;
      const finish = () => resolve(Buffer.concat(chunks));
      decoder.on('data', (c) => {
        if (size < max) {
          chunks.push(c);
          size += c.length;
        }
      });
      decoder.once('end', finish);
      decoder.once('error', finish);
      opus.once('error', () => decoder.end());
      opus.pipe(decoder);
    });
  }

  async process(pcm) {
    if (this.closed || pcmSeconds(pcm) < MIN_UTTERANCE_S) return;
    this.resetIdle();
    let heard;
    try {
      heard = await this.flow.stt.transcribe(pcmStereoToMonoWav(pcm), { prompt: 'Food order: pizza, shawarma, burger, sushi, بيتزا, شاورما' });
    } catch (err) {
      console.error('[voice] speech-to-text failed', err.message);
      return this.say("Sorry, I couldn't hear that. Could you say it again?");
    }
    if (!heard || heard.length < 2) return;
    let reply;
    try {
      reply = await this.agent.handle(heard);
    } catch (err) {
      console.error('[voice] agent failed', err.message);
      reply = 'Sorry, something went wrong on my side. Please try again.';
    }
    await this.say(reply);
    if (this.endAfterSpeaking) this.leave();
  }

  async say(text) {
    if (this.closed || !text) return;
    try {
      const audio = await this.flow.tts.synthesize(text);
      const resource =
        audio.kind === 'ogg'
          ? createAudioResource(audio.stream, { inputType: StreamType.OggOpus })
          : createAudioResource(Readable.from([toDiscordPcm(audio.pcm, audio.sampleRate, audio.channels)]), { inputType: StreamType.Raw });
      this.player.play(resource);
      await entersState(this.player, AudioPlayerStatus.Playing, 10_000);
      await entersState(this.player, AudioPlayerStatus.Idle, 60_000);
    } catch (err) {
      console.error('[voice] speaking failed', err.message);
    }
  }

  /** Private summary with the Place order button: ephemeral in the channel, or a DM if the interaction expired. */
  async showCheckout(cart) {
    const payload = ui.reviewMessage(this.session, cart, 'Here is your order. Tap **Place order** to confirm.');
    if (Date.now() - this.startedAt < INTERACTION_TOKEN_MS) {
      await this.interaction.followUp({ ...EPHEMERAL, ...payload });
    } else {
      await this.interaction.user.send(payload).catch(() => {
        throw new Error('I could not send you the order summary. Allow DMs from server members, or use /order.');
      });
    }
  }

  async onPlaced(session) {
    const eta = session.lastCart?.etaMinutes;
    await this.sayAndLeave(`Your order is placed${eta ? ` and should arrive in about ${eta} minutes` : ''}. Enjoy!`);
  }

  async sayAndLeave(text) {
    if (this.closed || this.leaving) return;
    this.leaving = true;
    await this.say(text);
    this.leave();
  }

  resetIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(async () => {
      await this.say("I'll leave now. Your order is saved; run slash voice order or slash order to continue.");
      this.leave();
    }, this.flow.config.voice.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  leave() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.player.stop(true);
    try {
      this.connection?.destroy();
    } catch {
      // already destroyed
    }
    this.flow.calls.delete(this.channel.guild.id);
  }
}
