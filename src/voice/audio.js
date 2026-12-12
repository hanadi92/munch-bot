// Audio helpers: Discord speaks 48 kHz 16-bit stereo PCM. Speech engines produce other rates and WAV files.

/** Builds a 16-bit PCM WAV file. */
export function wavFromPcm(pcm, sampleRate, channels = 1) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Converts 48 kHz 16-bit stereo PCM (what Discord's Opus decoder gives) to a mono WAV file. */
export function pcmStereoToMonoWav(pcm, sampleRate = 48000) {
  const frames = Math.floor(pcm.length / 4);
  const mono = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    const l = pcm.readInt16LE(i * 4);
    const r = pcm.readInt16LE(i * 4 + 2);
    mono.writeInt16LE(Math.round((l + r) / 2), i * 2);
  }
  return wavFromPcm(mono, sampleRate, 1);
}

/** Seconds of audio in a 48 kHz stereo 16-bit PCM buffer. */
export const pcmSeconds = (pcm) => pcm.length / (48000 * 4);

/** Reads a 16-bit PCM WAV. Tolerates streamed WAVs whose size fields are left at 0 or 0xFFFFFFFF. */
export function parseWav(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a WAV file');
  }
  let pos = 12;
  let fmt = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    let size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV data before format');
      if (fmt.format !== 1 || fmt.bits !== 16) throw new Error('only 16-bit PCM WAV is supported');
      if (size === 0 || size === 0xffffffff || body + size > buf.length) size = buf.length - body;
      return { pcm: buf.subarray(body, body + size - (size % (2 * fmt.channels))), sampleRate: fmt.sampleRate, channels: fmt.channels };
    }
    pos = body + size + (size % 2);
  }
  throw new Error('WAV has no data');
}

/** Resamples 16-bit PCM (any rate, mono or stereo) to 48 kHz stereo for Discord, with linear interpolation. */
export function toDiscordPcm(pcm, sampleRate, channels = 1) {
  const inFrames = Math.floor(pcm.length / (2 * channels));
  if (!inFrames) return Buffer.alloc(0);
  const outFrames = Math.floor((inFrames * 48000) / sampleRate);
  const out = Buffer.alloc(outFrames * 4);
  const sample = (frame, ch) => pcm.readInt16LE((frame * channels + Math.min(ch, channels - 1)) * 2);
  for (let i = 0; i < outFrames; i++) {
    const src = (i * sampleRate) / 48000;
    const a = Math.min(Math.floor(src), inFrames - 1);
    const b = Math.min(a + 1, inFrames - 1);
    const t = src - a;
    for (let ch = 0; ch < 2; ch++) {
      const v = sample(a, ch) * (1 - t) + sample(b, ch) * t;
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), (i * 2 + ch) * 2);
    }
  }
  return out;
}
