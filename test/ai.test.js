import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLlm } from '../src/ai/llm.js';
import { createStt, createTts, splitCommand } from '../src/ai/speech.js';
import { WebSocketServer } from 'ws';
import { loadConfig, validateConfig, voiceMissing } from '../src/config.js';

const tools = [{ name: 'search_dishes', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } } } }];
const history = [
  { role: 'user', text: 'pizza please' },
  { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'search_dishes', input: { query: 'pizza' } }] },
  { role: 'tool', results: [{ id: 'c1', name: 'search_dishes', content: '[{"restaurant":"Pizza Piazza"}]', isError: false }] },
];

function recorder(response) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body });
    return typeof response === 'function' ? response(url) : Response.json(response);
  };
  return { calls, fetchImpl };
}

test('LLM: Anthropic adapter maps tools, tool results and caching', async () => {
  const r = recorder({ content: [{ type: 'text', text: 'Found one.' }, { type: 'tool_use', id: 'c2', name: 'search_dishes', input: { query: 'x' } }], stop_reason: 'tool_use' });
  const llm = createLlm({ provider: 'anthropic', apiKey: 'k', baseUrl: 'https://api.anthropic.com', model: 'claude-haiku-5-5' }, r.fetchImpl);
  const out = await llm.chat({ system: 'sys', messages: history, tools });
  assert.equal(r.calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(r.calls[0].init.headers['x-api-key'], 'k');
  const body = r.calls[0].body;
  assert.equal(body.model, 'claude-haiku-5-5');
  assert.equal(body.tools[0].input_schema.type, 'object');
  assert.deepEqual(body.tools.at(-1).cache_control, { type: 'ephemeral' });
  assert.equal(body.messages[1].content[0].type, 'tool_use');
  assert.equal(body.messages[2].content[0].tool_use_id, 'c1');
  assert.deepEqual(out, { text: 'Found one.', toolCalls: [{ id: 'c2', name: 'search_dishes', input: { query: 'x' } }] });
});

test('LLM: OpenAI-compatible adapter (OpenAI, OpenRouter, Ollama...) maps the same conversation', async () => {
  const r = recorder({ choices: [{ message: { content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'search_dishes', arguments: '{"query":"x"}' } }] } }] });
  const llm = createLlm({ provider: 'openai-compatible', apiKey: '', baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b' }, r.fetchImpl);
  const out = await llm.chat({ system: 'sys', messages: history, tools });
  assert.equal(r.calls[0].url, 'http://localhost:11434/v1/chat/completions');
  assert.equal(r.calls[0].init.headers.authorization, undefined, 'no key sent to a local server');
  const body = r.calls[0].body;
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[2].tool_calls[0].function.arguments, '{"query":"pizza"}');
  assert.equal(body.messages[3].role, 'tool');
  assert.equal(body.messages[3].tool_call_id, 'c1');
  assert.equal(body.tools[0].function.parameters.type, 'object');
  assert.deepEqual(out, { text: '', toolCalls: [{ id: 'c2', name: 'search_dishes', input: { query: 'x' } }] });
});

test('speech-to-text: OpenAI-compatible and whisper.cpp', async () => {
  const a = recorder({ text: ' large pepperoni ' });
  const stt = createStt({ provider: 'openai', apiKey: 'k', baseUrl: 'https://api.openai.com/v1', model: 'gpt-transcribe', language: 'ar' }, a.fetchImpl);
  assert.equal(await stt.transcribe(Buffer.from('RIFF')), 'large pepperoni');
  assert.equal(a.calls[0].url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(a.calls[0].body.get('model'), 'gpt-transcribe');
  assert.equal(a.calls[0].body.get('language'), 'ar');

  const b = recorder({ text: 'بيتزا' });
  const local = createStt({ provider: 'whisper-cpp', baseUrl: 'http://whisper:8080' }, b.fetchImpl);
  assert.equal(await local.transcribe(Buffer.from('RIFF')), 'بيتزا');
  assert.equal(b.calls[0].url, 'http://whisper:8080/inference');
});

test('text-to-speech: Piper picks the Arabic or English voice and returns PCM', async () => {
  // A stand-in "piper" that writes a short 22.05 kHz WAV and echoes which model it was given.
  const dir = await mkdtemp(path.join(tmpdir(), 'piper-'));
  const fake = path.join(dir, 'fake-piper.mjs');
  await writeFile(
    fake,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const model = args[args.indexOf('-m') + 1];
let text = '';
process.stdin.on('data', (c) => (text += c)).on('end', () => {
  const pcm = Buffer.alloc(2205 * 2);
  for (let i = 0; i < 2205; i++) pcm.writeInt16LE(model.includes('ar') ? 111 : 222, i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(0xffffffff, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(22050, 24);
  h.writeUInt32LE(44100, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(0xffffffff, 40);
  process.stdout.write(Buffer.concat([h, pcm]));
});
`,
  );
  await chmod(fake, 0o755);
  const tts = createTts({ provider: 'piper', piper: { command: `${process.execPath} ${fake}`, voiceAr: '/voices/ar_JO-kareem-medium.onnx', voiceEn: '/voices/en_US-lessac-medium.onnx' } });
  const ar = await tts.synthesize('طلبك جاهز');
  assert.equal(ar.kind, 'pcm');
  assert.equal(ar.sampleRate, 22050);
  assert.equal(ar.pcm.readInt16LE(0), 111);
  const en = await tts.synthesize('Your order is ready');
  assert.equal(en.pcm.readInt16LE(0), 222);
  const broken = createTts({ provider: 'piper', piper: { command: 'definitely-not-installed-piper', voiceEn: '/x.onnx' } });
  await assert.rejects(broken.synthesize('hi'), /could not run/);
});

test('text-to-speech: OpenAI-compatible returns Ogg/Opus', async () => {
  const r = recorder(() => new Response(new Uint8Array([79, 103, 103, 83])));
  const tts = createTts({ provider: 'openai', apiKey: 'k', baseUrl: 'http://kokoro:8880/v1', model: 'kokoro', voice: 'af_heart' }, { fetchImpl: r.fetchImpl });
  const out = await tts.synthesize('hello');
  assert.equal(out.kind, 'ogg');
  const chunks = [];
  for await (const c of out.stream) chunks.push(c);
  assert.equal(Buffer.concat(chunks).toString(), 'OggS');
  assert.equal(r.calls[0].body.response_format, 'opus');
  assert.equal(r.calls[0].body.model, 'kokoro');
});

test('command lines split safely, with quotes for paths with spaces', () => {
  assert.deepEqual(splitCommand('python3 -m piper'), ['python3', '-m', 'piper']);
  assert.deepEqual(splitCommand('"/opt/my tools/piper" --cuda'), ['/opt/my tools/piper', '--cuda']);
});

test('config: defaults are Haiku, gpt-transcribe and OpenAI realtime voice; missing pieces are named', () => {
  const saved = { ...process.env };
  try {
    for (const k of Object.keys(process.env)) if (/^(LLM_|STT_|TTS_|PIPER_|OPENAI_|ANTHROPIC_)/.test(k)) delete process.env[k];
    let cfg = loadConfig();
    assert.equal(cfg.llm.provider, 'anthropic');
    assert.equal(cfg.llm.model, 'claude-haiku-5-5');
    assert.equal(cfg.stt.model, 'gpt-transcribe');
    assert.equal(cfg.tts.provider, 'openai-realtime');
    assert.equal(cfg.tts.realtime.model, 'gpt-realtime-2.1-mini');
    assert.deepEqual(voiceMissing(cfg), ['ANTHROPIC_API_KEY (or LLM_API_KEY)', 'OPENAI_API_KEY (or STT_API_KEY)', 'OPENAI_API_KEY (or TTS_API_KEY)']);
    process.env.ANTHROPIC_API_KEY = 'a';
    process.env.OPENAI_API_KEY = 'o';
    assert.deepEqual(voiceMissing(loadConfig()), [], 'two keys are enough for the defaults');
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;

    Object.assign(process.env, {
      LLM_PROVIDER: 'openai-compatible',
      LLM_BASE_URL: 'http://ollama:11434/v1',
      LLM_MODEL: 'qwen3:8b',
      STT_PROVIDER: 'whisper-cpp',
      STT_BASE_URL: 'http://whisper:8080',
      TTS_PROVIDER: 'openai',
      TTS_BASE_URL: 'http://kokoro:8880/v1',
      TTS_MODEL: 'kokoro',
    });
    cfg = loadConfig();
    assert.deepEqual(voiceMissing(cfg), [], 'a fully local setup needs no API keys');

    process.env.TTS_PROVIDER = 'elevenlabs';
    assert.ok(validateConfig(loadConfig()).some((p) => /TTS_PROVIDER/.test(p)));
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('text-to-speech: OpenAI realtime voice reads the text and returns 24 kHz PCM', async () => {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.on('listening', r));
  const seen = { auth: null, events: [], url: null };
  wss.on('connection', (ws, req) => {
    seen.auth = req.headers.authorization;
    seen.url = req.url;
    ws.on('message', (raw) => {
      const ev = JSON.parse(raw.toString());
      seen.events.push(ev);
      if (ev.type === 'response.create') {
        const a = Buffer.alloc(480 * 2, 0x01);
        ws.send(JSON.stringify({ type: 'response.output_audio.delta', delta: a.toString('base64') }));
        ws.send(JSON.stringify({ type: 'response.output_audio.delta', delta: a.toString('base64') }));
        ws.send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }));
      }
    });
  });
  try {
    const tts = createTts({ provider: 'openai-realtime', realtime: { url: `ws://127.0.0.1:${wss.address().port}/v1/realtime`, model: 'gpt-realtime-2.1-mini', voice: 'marin', apiKey: 'k' } });
    const out = await tts.synthesize('طلبك جاهز');
    assert.equal(out.kind, 'pcm');
    assert.equal(out.sampleRate, 24000);
    assert.equal(out.pcm.length, 480 * 2 * 2);
    assert.equal(seen.auth, 'Bearer k');
    assert.match(seen.url, /model=gpt-realtime-2\.1-mini/);
    const session = seen.events.find((e) => e.type === 'session.update').session;
    assert.deepEqual(session.output_modalities, ['audio']);
    assert.equal(session.audio.output.voice, 'marin');
    assert.match(session.instructions, /word for word/);
    assert.equal(seen.events.find((e) => e.type === 'conversation.item.create').item.content[0].text, 'طلبك جاهز');

    // an error event is reported, not hung on
    wss.removeAllListeners('connection');
    wss.on('connection', (ws) => ws.on('message', () => ws.send(JSON.stringify({ type: 'error', error: { message: 'invalid model' } }))));
    await assert.rejects(tts.synthesize('hi'), /invalid model/);
  } finally {
    await new Promise((r) => wss.close(r));
  }
});
