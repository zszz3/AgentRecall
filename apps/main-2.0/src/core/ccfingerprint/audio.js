// `ccfp probe --audio` (experimental): beep-count clips sent as audio input over the OpenAI Responses API.
// Only a backend that really hears audio can count the beeps. GPT-6.3 Astra is OpenAI's first model with
// native audio input, so a relay that sells it but serves GPT-6.2 or a text-only model cannot answer.
// The clips are synthesized here (16 kHz mono PCM16 sine bursts in a WAV container), new for every seed.

export const AUDIO_RATE = 16000;
const BEEP_MS = 200;
const FADE_MS = 10;
const GAP_MS = 350;
const EDGE_MS = 300;
const FREQS = [440, 660, 880];

export const AUDIO_PROMPT = {
  zh: '这段音频里有几声蜂鸣？只回答数字。',
  en: 'How many beeps are in this audio clip? Answer only the number.'
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// `count` beeps of `freq` Hz: 300 ms silence, then 200 ms tone (10 ms fade in/out) + 350 ms gap per beep.
export function beepClip(count, freq = 660, rate = AUDIO_RATE) {
  const n = (ms) => Math.round((ms * rate) / 1000);
  const total = n(EDGE_MS) * 2 + count * (n(BEEP_MS) + n(GAP_MS));
  const pcm = new Int16Array(total);
  let pos = n(EDGE_MS);
  const beep = n(BEEP_MS);
  const fade = n(FADE_MS);
  for (let b = 0; b < count; b++) {
    for (let i = 0; i < beep; i++) {
      const env = Math.min(1, i / fade, (beep - 1 - i) / fade);
      pcm[pos + i] = Math.round(0.5 * 32767 * env * Math.sin((2 * Math.PI * freq * i) / rate));
    }
    pos += beep + n(GAP_MS);
  }
  return pcm;
}

// RIFF/WAVE container: PCM, mono, 16-bit little-endian.
export function wav(pcm, rate = AUDIO_RATE) {
  const data = Buffer.alloc(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) data.writeInt16LE(pcm[i], i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16); // fmt chunk size
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); // byte rate
  h.writeUInt16LE(2, 32); // block align
  h.writeUInt16LE(16, 34); // bits per sample
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

// Samples back out of a WAV made by wav() (used by tests and by mock backends).
export function readWav(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  const rate = b.readUInt32LE(24);
  const size = b.readUInt32LE(40);
  const pcm = new Int16Array(size / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = b.readInt16LE(44 + i * 2);
  return { rate, pcm };
}

// Count bursts with a 10 ms energy envelope (what a listener hears as separate beeps).
export function countBeeps(pcm, rate = AUDIO_RATE) {
  const win = Math.round(rate / 100);
  let beeps = 0;
  let on = false;
  for (let start = 0; start + win <= pcm.length; start += win) {
    let peak = 0;
    for (let i = start; i < start + win; i++) peak = Math.max(peak, Math.abs(pcm[i]));
    const loud = peak > 3000;
    if (loud && !on) beeps++;
    on = loud;
  }
  return beeps;
}

export function audioPart(wavBuf) {
  return { type: 'input_audio', audio_url: `data:audio/wav;base64,${Buffer.from(wavBuf).toString('base64')}` };
}

// Three clips with different beep counts (2..7) and pitches, reproducible from the seed.
export function buildAudioTasks(seed) {
  const r = mulberry32(seed ^ 0xa0d10);
  const counts = [];
  while (counts.length < 3) {
    const c = 2 + Math.floor(r() * 6);
    if (!counts.includes(c)) counts.push(c);
  }
  return counts.map((expected, i) => ({ id: `audio_${i + 1}`, expected, freq: FREQS[i] }));
}

const WORDS = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10
};

// First number in the answer: digits, Chinese numerals or English number words.
export function answerNumber(text) {
  const s = String(text ?? '').toLowerCase();
  const m = s.match(/\d+|[一二两三四五六七八九十]|\b(?:one|two|three|four|five|six|seven|eight|nine|ten)\b/);
  if (!m) return null;
  return /\d/.test(m[0]) ? parseInt(m[0], 10) : WORDS[m[0]];
}

// Judge the clips. Only applies when the requested model is published as taking audio input.
//   passed ≥ 2 of 3  → the backend hears audio (fits any audio-native model, so no bonus)
//   every call failed → note only: a relay that drops audio and a non-audio backend look the same
//   answered but < 2 right → soft flag
export function scoreAudio(audio, requestedIdentity) {
  const clips = audio?.clips || [];
  const total = clips.length;
  const passed = clips.filter((c) => c.pass).length;
  const errors = clips.filter((c) => c.meta?.error).length;
  const applies = !!requestedIdentity?.input?.includes('audio');
  let status;
  if (!total) status = 'none';
  else if (errors === total) status = 'rejected';
  else if (passed >= Math.min(2, total)) status = 'hears';
  else status = 'deaf';
  return { applies, total, passed, errors, status, seed: audio?.seed ?? null, clips: clips.map((c) => ({ id: c.id, expected: c.expected, answer: c.answer, pass: c.pass, error: c.meta?.error || undefined })) };
}
