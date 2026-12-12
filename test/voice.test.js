import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OrderAgent } from '../src/voice/agent.js';
import { pcmSeconds, pcmStereoToMonoWav, parseWav, toDiscordPcm, wavFromPcm } from '../src/voice/audio.js';
import { fakeInteraction, sandboxApp } from './helpers.js';

/** A scripted stand-in for the AI model (neutral message format): each turn returns the next canned answer. */
function scriptedLlm(steps) {
  const seen = [];
  return {
    seen,
    async chat({ messages, tools, system }) {
      seen.push({ messages: structuredClone(messages), tools, system });
      const step = steps.shift();
      if (!step) throw new Error('script ran out');
      return step(messages);
    },
  };
}

const lastToolResult = (messages) => JSON.parse(messages.at(-1).results[0].content);
const toolUse = (id, name, input) => ({ text: '', toolCalls: [{ id, name, input }] });
const say = (text) => ({ text, toolCalls: [] });

test('voice agent builds the basket and shows checkout, but never places the order', async () => {
  const t = await sandboxApp();
  try {
    const { engine, food } = t.app;
    const s = engine.start('v1', { channel: 'voice' });
    s.loc = (await food.addresses('v1'))[0];
    const shown = [];
    let ids = {};
    const llm = scriptedLlm([
      () => toolUse('t1', 'search_dishes', { query: 'shawarma' }),
      (m) => {
        const r = lastToolResult(m)[0];
        ids = { restaurant_id: r.restaurant_id, item_id: r.items[0].item_id };
        return toolUse('t2', 'get_item_options', ids);
      },
      (m) => {
        const regular = lastToolResult(m).groups[0].options.find((o) => o.name === 'Regular');
        return toolUse('t3', 'add_to_order', { ...ids, quantity: 2, option_ids: [regular.option_id] });
      },
      (m) => {
        assert.equal(lastToolResult(m).total, 6.25); // 2 × 2.50 + 1.00 delivery + 0.25 service
        return say('Added two chicken shawarma wraps, 6.25 dinars total. Anything else?');
      },
      () => toolUse('t4', 'show_checkout', {}),
      (m) => {
        assert.equal(lastToolResult(m).shown, true);
        return say('Your order is on your screen. Tap Place order to confirm.');
      },
    ]);
    const agent = new OrderAgent({ llm, engine, food, session: s, onCheckout: async (cart) => shown.push(cart) });

    assert.match(await agent.handle('I want two shawarma wraps'), /6\.25/);
    assert.match(await agent.handle("That's it"), /Place order/);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].total, 6.25);
    assert.ok(!t.mock.calls.some((c) => c.name === 'cart_checkout'), 'the agent cannot check out');
    assert.ok(llm.seen[0].tools.every((x) => x.parameters && !/^(checkout|place)/.test(x.name)));
    assert.match(llm.seen[0].system, /Never say the delivery address/);

    // the human confirmation goes through the engine
    assert.equal((await engine.place(s)).status, 'placed');
  } finally {
    await t.close();
  }
});

test('tool errors are returned to the model instead of crashing the call', async () => {
  const t = await sandboxApp();
  try {
    const { engine, food } = t.app;
    const s = engine.start('v2');
    s.loc = (await food.addresses('v2'))[0];
    const llm = scriptedLlm([
      () => toolUse('a', 'add_to_order', { restaurant_id: 30102, item_id: 700201 }), // closed restaurant
      (m) => {
        assert.match(m.at(-1).results[0].content, /closed/);
        assert.equal(m.at(-1).results[0].isError, true);
        return say('Sakura is closed right now. Want something else?');
      },
    ]);
    const agent = new OrderAgent({ llm, engine, food, session: s, onCheckout: async () => {} });
    assert.match(await agent.handle('sushi from sakura'), /closed/);
  } finally {
    await t.close();
  }
});

test('audio: Discord PCM to mono WAV, WAV parsing, and resampling to 48 kHz stereo', () => {
  const frames = 48000;
  const pcm = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    pcm.writeInt16LE(1000, i * 4);
    pcm.writeInt16LE(3000, i * 4 + 2);
  }
  assert.equal(pcmSeconds(pcm), 1);
  const wav = pcmStereoToMonoWav(pcm);
  const parsed = parseWav(wav);
  assert.equal(parsed.sampleRate, 48000);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.pcm.readInt16LE(0), 2000);

  // 22050 Hz mono (Piper's usual rate) → 48 kHz stereo, same duration, same level
  const mono = Buffer.alloc(22050 * 2);
  for (let i = 0; i < 22050; i++) mono.writeInt16LE(500, i * 2);
  const out = toDiscordPcm(mono, 22050, 1);
  assert.equal(out.length, 48000 * 4);
  assert.equal(out.readInt16LE(4000), 500);
  assert.equal(out.readInt16LE(4002), 500);

  // streamed WAV with an unknown data size still parses
  const streamed = wavFromPcm(mono, 22050, 1);
  streamed.writeUInt32LE(0xffffffff, 40);
  assert.equal(parseWav(streamed).pcm.length, mono.length);
});

test('/voiceorder names what is missing before joining', async () => {
  const off = await sandboxApp({ tts: { provider: 'piper', piper: { voiceAr: '', voiceEn: '' } }, llm: { apiKey: '' } });
  try {
    const i = fakeInteraction({ command: 'voiceorder' });
    await off.app.voice.start(i);
    assert.match(i.last().content, /not set up/);
    assert.match(i.last().content, /PIPER_VOICE_AR/);
  } finally {
    await off.close();
  }
  const on = await sandboxApp({ llm: { apiKey: 'a' }, stt: { apiKey: 'b' }, tts: { provider: 'piper', piper: { voiceAr: '/v/ar.onnx' } } });
  try {
    const i = fakeInteraction({ command: 'voiceorder' });
    i.member = { voice: { channel: null } };
    await on.app.voice.start(i);
    assert.match(i.last().content, /Join a voice channel first/);
  } finally {
    await on.close();
  }
});
