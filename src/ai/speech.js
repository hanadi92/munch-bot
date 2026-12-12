// Speech-to-text and text-to-speech behind small interfaces, so each provider is a setting.
//
//   const stt = createStt(config.stt);   const text = await stt.transcribe(wavBuffer);
//   const tts = createTts(config.tts);   const audio = await tts.synthesize('Hello');
//     audio = { kind: 'ogg', stream }                          Ogg/Opus, played as-is
//          or { kind: 'pcm', pcm, sampleRate, channels }       16-bit PCM, resampled for Discord
//
// Speech-to-text providers:
//   openai       Any OpenAI-compatible /audio/transcriptions API: OpenAI (gpt-transcribe), Groq,
//                or local servers such as Speaches / faster-whisper-server.
//   whisper-cpp  A local whisper.cpp server (/inference).
// Text-to-speech providers:
//   piper        Piper running on your server (free, offline). One voice per language.
//   openai-realtime  OpenAI's realtime voice models (gpt-realtime-2.1-mini), which replace the /audio/speech
//                    models OpenAI retires on Jan 6, 2027. The model is told to read the text word for word.
//   openai       Any OpenAI-compatible /audio/speech API (e.g. local Kokoro-FastAPI).
//   command      Any program that reads text on stdin and writes a WAV to stdout.
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import WebSocket from 'ws';
import { parseWav } from '../voice/audio.js';

export const STT_PROVIDERS = ['openai', 'whisper-cpp'];
export const TTS_PROVIDERS = ['openai-realtime', 'piper', 'openai', 'command'];

const ARABIC = /[؀-ۿ]/;

export function createStt(cfg, fetchImpl = fetch) {
  switch (cfg.provider) {
    case 'openai':
      return {
        async transcribe(wav, { prompt } = {}) {
          const form = new FormData();
          form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
          form.append('model', cfg.model);
          if (cfg.language) form.append('language', cfg.language);
          if (prompt) form.append('prompt', prompt);
          const res = await fetchImpl(`${cfg.baseUrl}/audio/transcriptions`, {
            method: 'POST',
            headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
            body: form,
          });
          if (!res.ok) throw new Error(`speech-to-text HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
          return String((await res.json()).text || '').trim();
        },
      };
    case 'whisper-cpp':
      return {
        async transcribe(wav) {
          const form = new FormData();
          form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
          form.append('response_format', 'json');
          if (cfg.language) form.append('language', cfg.language);
          const res = await fetchImpl(`${cfg.baseUrl}/inference`, { method: 'POST', body: form });
          if (!res.ok) throw new Error(`whisper.cpp HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
          return String((await res.json()).text || '').trim();
        },
      };
    default:
      throw new Error(`Unknown STT_PROVIDER "${cfg.provider}". Use one of: ${STT_PROVIDERS.join(', ')}`);
  }
}

export function createTts(cfg, { fetchImpl = fetch, run = runCommand } = {}) {
  switch (cfg.provider) {
    case 'openai-realtime':
      return { synthesize: (text) => realtimeSpeak(cfg.realtime, text) };
    case 'piper':
      return {
        async synthesize(text) {
          const model = ARABIC.test(text) ? cfg.piper.voiceAr || cfg.piper.voiceEn : cfg.piper.voiceEn || cfg.piper.voiceAr;
          if (!model) throw new Error('Set PIPER_VOICE_AR and/or PIPER_VOICE_EN to Piper .onnx voice files');
          const [bin, ...pre] = splitCommand(cfg.piper.command);
          return { kind: 'pcm', ...parseWav(await run(bin, [...pre, '-m', model, '-f', '-'], text)) };
        },
      };
    case 'openai':
      return {
        async synthesize(text) {
          const res = await fetchImpl(`${cfg.baseUrl}/audio/speech`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
            body: JSON.stringify({ model: cfg.model, voice: cfg.voice, input: text, response_format: 'opus' }),
          });
          if (!res.ok || !res.body) throw new Error(`text-to-speech HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
          return { kind: 'ogg', stream: Readable.fromWeb(res.body) };
        },
      };
    case 'command':
      return {
        async synthesize(text) {
          const [bin, ...args] = splitCommand(cfg.command);
          if (!bin) throw new Error('Set TTS_COMMAND');
          return { kind: 'pcm', ...parseWav(await run(bin, args, text)) };
        },
      };
    default:
      throw new Error(`Unknown TTS_PROVIDER "${cfg.provider}". Use one of: ${TTS_PROVIDERS.join(', ')}`);
  }
}

/** Splits "python3 -m piper" into argv. Quotes are supported for paths with spaces. */
export function splitCommand(cmd = '') {
  return (String(cmd).match(/"[^"]*"|'[^']*'|\S+/g) || []).map((s) => s.replace(/^["']|["']$/g, ''));
}

/** Runs a program with text on stdin and returns its stdout. No shell is involved. */
export function runCommand(bin, args, input, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => (err = (err + c).slice(-500)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`could not run ${bin}: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${bin} exited with ${code}: ${err.trim()}`));
    });
    child.stdin.end(input);
  });
}

const READ_ALOUD =
  'You are a text-to-speech voice. Read the user message aloud exactly as written, word for word, in its own language. ' +
  'Do not answer it, translate it, add or leave out anything.';

/** Speaks text with an OpenAI realtime model over a WebSocket; returns 24 kHz mono PCM. */
export function realtimeSpeak(cfg, text, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = `${cfg.url}?model=${encodeURIComponent(cfg.model)}`;
    const ws = new WebSocket(url, { headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {} });
    const chunks = [];
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closed
      }
      if (err) reject(err);
      else if (!chunks.length) reject(new Error('realtime voice returned no audio'));
      else resolve({ kind: 'pcm', pcm: Buffer.concat(chunks), sampleRate: 24000, channels: 1 });
    };
    const timer = setTimeout(() => finish(new Error('realtime voice timed out')), timeoutMs);
    ws.on('open', () => {
      const send = (o) => ws.send(JSON.stringify(o));
      send({
        type: 'session.update',
        session: {
          type: 'realtime',
          output_modalities: ['audio'],
          instructions: READ_ALOUD,
          audio: { output: { format: { type: 'audio/pcm', rate: 24000 }, voice: cfg.voice } },
        },
      });
      send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
      send({ type: 'response.create', response: { output_modalities: ['audio'] } });
    });
    ws.on('message', (raw) => {
      let ev;
      try {
        ev = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if ((ev.type === 'response.output_audio.delta' || ev.type === 'response.audio.delta') && ev.delta) {
        chunks.push(Buffer.from(ev.delta, 'base64'));
      } else if (ev.type === 'response.done') {
        const failed = ev.response?.status === 'failed';
        finish(failed ? new Error(`realtime voice failed: ${JSON.stringify(ev.response?.status_details || {})}`) : null);
      } else if (ev.type === 'error') {
        finish(new Error(`realtime voice error: ${ev.error?.message || 'unknown'}`));
      }
    });
    ws.on('error', (e) => finish(new Error(`realtime voice connection failed: ${e.message}`)));
    ws.on('close', () => finish(chunks.length ? null : new Error('realtime voice closed before any audio')));
  });
}
