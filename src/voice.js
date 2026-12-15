// Voice-over: turn narration into speech with ElevenLabs, OpenAI (or any OpenAI-compatible
// speech endpoint) or macOS's built-in `say`, cache the audio, and lay the lines on a timeline.
// API keys are read from the environment only, so they never pass through tool arguments or logs.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { expand } from './annotate.js';

const exec = promisify(execFile);
export const CACHE_DIR = path.join(os.homedir(), '.demoreel', 'voice-cache');
const env = (...names) => names.map((n) => process.env[n]?.trim()).find(Boolean);
const openaiBase = () => (env('DEMOREEL_OPENAI_BASE_URL', 'OPENAI_BASE_URL') || 'https://api.openai.com/v1').replace(/\/+$/, '');
const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'];

async function apiError(res, label, keyName) {
  let detail = '';
  try {
    const body = await res.text();
    try { const j = JSON.parse(body); detail = j.detail?.message || j.detail?.status || (typeof j.detail === 'string' ? j.detail : '') || j.error?.message || j.message || body; }
    catch { detail = body; }
  } catch {}
  detail = String(detail).slice(0, 400);
  if (res.status === 401 || res.status === 403) return new Error(`${label} refused the API key (${res.status}). Check ${keyName}. ${detail}`.trim());
  if (res.status === 429) return new Error(`${label} rate limit or quota reached (429). ${detail}`.trim());
  return new Error(`${label} speech request failed (${res.status}). ${detail}`.trim());
}

export const PROVIDERS = {
  elevenlabs: {
    label: 'ElevenLabs', keyName: 'ELEVENLABS_API_KEY', ext: 'mp3',
    key: () => env('ELEVENLABS_API_KEY', 'XI_API_KEY'),
    defaults: { voice: 'JBFqnCBsd6RMkjVDRZzb', model: 'eleven_multilingual_v2' }, // George, a premade voice every account has
    async voices(key) {
      const res = await fetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw await apiError(res, 'ElevenLabs', 'ELEVENLABS_API_KEY');
      const { voices = [] } = await res.json();
      return voices.map((v) => ({ id: v.voice_id, name: v.name, category: v.category, ...(v.labels && Object.keys(v.labels).length ? { labels: v.labels } : {}) }));
    },
    async resolveVoice(voice, key) {
      if (/^[A-Za-z0-9]{20}$/.test(voice)) return voice;
      const want = voice.toLowerCase();
      const all = await this.voices(key);
      const hit = all.find((v) => v.name.toLowerCase() === want) || all.find((v) => v.name.toLowerCase().startsWith(want));
      if (!hit) throw new Error(`ElevenLabs has no voice named "${voice}" on this account. Run list_voices to see them, or pass a voice id.`);
      return hit.id;
    },
    async synth({ text, voice, model, speed, voiceSettings, language }, key) {
      const settings = { ...(voiceSettings || {}), ...(speed ? { speed: Math.max(0.7, Math.min(1.2, speed)) } : {}) };
      const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, {
        method: 'POST', signal: AbortSignal.timeout(180_000),
        headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
        body: JSON.stringify({ text, model_id: model, ...(Object.keys(settings).length ? { voice_settings: settings } : {}), ...(language ? { language_code: language } : {}) }),
      });
      if (!res.ok) throw await apiError(res, 'ElevenLabs', 'ELEVENLABS_API_KEY');
      return Buffer.from(await res.arrayBuffer());
    },
  },
  openai: {
    label: 'OpenAI', keyName: 'OPENAI_API_KEY', ext: 'mp3',
    // A custom base URL (any OpenAI-compatible /audio/speech server) may need no key.
    key: () => env('DEMOREEL_OPENAI_API_KEY', 'OPENAI_API_KEY') || (env('DEMOREEL_OPENAI_BASE_URL', 'OPENAI_BASE_URL') ? 'none' : undefined),
    defaults: { voice: 'alloy', model: 'gpt-4o-mini-tts' },
    async voices() { return OPENAI_VOICES.map((v) => ({ id: v, name: v })); },
    async resolveVoice(voice) { return voice; },
    async synth({ text, voice, model, speed, instructions }, key) {
      const res = await fetch(`${openaiBase()}/audio/speech`, {
        method: 'POST', signal: AbortSignal.timeout(180_000),
        headers: { ...(key !== 'none' ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json' },
        body: JSON.stringify({ model, voice, input: text, response_format: 'mp3', ...(speed ? { speed: Math.max(0.25, Math.min(4, speed)) } : {}), ...(instructions ? { instructions } : {}) }),
      });
      if (!res.ok) throw await apiError(res, 'OpenAI', 'OPENAI_API_KEY');
      return Buffer.from(await res.arrayBuffer());
    },
  },
  system: {
    label: 'macOS say', keyName: null, ext: 'aiff',
    key: () => 'local',
    defaults: { voice: null, model: null },
    async voices() {
      const { stdout } = await exec('say', ['-v', '?']);
      return stdout.split('\n').map((l) => l.match(/^(.*?)\s+([a-z]{2,3}_[A-Za-z0-9]+)\s+#\s?(.*)$/)).filter(Boolean)
        .map(([, name, locale, sample]) => ({ id: name.trim(), name: name.trim(), locale, sample }));
    },
    async resolveVoice(voice) { return voice; },
    async synth({ text, voice, speed }, _key, file) {
      const args = [...(voice ? ['-v', voice] : []), ...(speed ? ['-r', String(Math.round(185 * speed))] : []), '-o', file, '--', text];
      try { await exec('say', args, { timeout: 120_000 }); }
      catch (e) { throw new Error(`macOS say failed${voice ? ` (is "${voice}" installed? run list_voices)` : ''}: ${(e.stderr || e.message).slice(0, 300)}`); }
      return null;
    },
  },
};

/** Which providers can be used right now (never returns the keys themselves). */
export function providerStatus() {
  return Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, {
    ready: Boolean(p.key()), ...(p.keyName ? { key: p.keyName } : {}),
    ...(id === 'openai' && env('DEMOREEL_OPENAI_BASE_URL', 'OPENAI_BASE_URL') ? { baseUrl: openaiBase() } : {}),
  }]));
}

/** Explicit provider, else DEMOREEL_TTS_PROVIDER, else the first one with a key (ElevenLabs, OpenAI), else macOS say. */
export function pickProvider(requested) {
  const id = requested || env('DEMOREEL_TTS_PROVIDER') || (PROVIDERS.elevenlabs.key() ? 'elevenlabs' : PROVIDERS.openai.key() ? 'openai' : 'system');
  const p = PROVIDERS[id];
  if (!p) throw new Error(`Unknown voice provider "${id}". Use ${Object.keys(PROVIDERS).join(', ')}.`);
  if (!p.key()) throw new Error(`${p.label} needs an API key: set ${p.keyName} in the environment the MCP server runs in (for example \`claude mcp add demoreel -e ${p.keyName}=… -- npx -y demoreel-mcp\`).`);
  return { id, p };
}

export async function audioDuration(file) {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  const d = Number(stdout.trim());
  if (!(d > 0)) throw new Error(`Could not read the length of ${file}`);
  return d;
}

/**
 * Speak `text` and return { file, duration, provider, voice, model, cached }.
 * Results are cached by content, so re-polishing a video does not pay for the same line twice.
 */
export async function synthesize({ text, provider, voice, model, speed, instructions, voiceSettings, language, output, cache = true }) {
  text = String(text ?? '').trim();
  if (!text) throw new Error('Nothing to say: text is empty.');
  const { id, p } = pickProvider(provider);
  const key = p.key();
  const resolvedVoice = voice || p.defaults.voice ? await p.resolveVoice(voice || p.defaults.voice, key) : null;
  const opts = { text, voice: resolvedVoice, model: model || p.defaults.model, speed, instructions, voiceSettings, language };
  const hash = crypto.createHash('sha256').update(JSON.stringify({ id, ...opts, base: id === 'openai' ? openaiBase() : undefined })).digest('hex').slice(0, 24);
  await fs.mkdir(CACHE_DIR, { recursive: true });
  const cached = path.join(CACHE_DIR, `${hash}.${p.ext}`);
  let hit = false;
  if (cache) hit = await fs.stat(cached).then((s) => s.size > 0, () => false);
  if (!hit) {
    const tmp = `${cached}.${process.pid}.${Date.now()}.tmp.${p.ext}`;
    try {
      const buf = await p.synth(opts, key, tmp);
      if (buf) { if (!buf.length) throw new Error(`${p.label} returned no audio.`); await fs.writeFile(tmp, buf); }
      await fs.rename(tmp, cached);
    } finally { await fs.rm(tmp, { force: true }); }
  }
  let file = cached;
  if (output) { file = expand(output); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.copyFile(cached, file); }
  return { file, duration: await audioDuration(file), provider: id, voice: resolvedVoice || 'default', model: opts.model, cached: hit };
}

export async function listVoices(provider) {
  const { id, p } = pickProvider(provider);
  return { provider: id, voices: await p.voices(p.key()) };
}

/** Synthesize several lines, a few at a time, keeping their order. */
export async function synthesizeAll(texts, voiceOpts = {}, concurrency = 3) {
  const out = new Array(texts.length);
  let next = 0;
  const worker = async () => { while (next < texts.length) { const i = next++; out[i] = await synthesize({ ...voiceOpts, text: texts[i] }); } };
  await Promise.all(Array.from({ length: Math.min(concurrency, texts.length) }, worker));
  return out;
}

/**
 * Place spoken lines on a timeline so none talks over another.
 * lines: [{ at?, duration }] — `at` is the wanted start; a line with no `at` follows the previous one.
 * Returns the lines with `at` set, plus `shifted` when a line had to wait for the one before it.
 */
export function layoutLines(lines, { gap = 0.25, first = 0.3 } = {}) {
  let end = 0;
  return lines.map((l, i) => {
    const wanted = l.at ?? (i === 0 ? first : end + gap);
    const at = Math.max(wanted, i === 0 ? 0 : end + gap);
    end = at + l.duration;
    return { ...l, at, ...(at > wanted + 0.01 ? { shifted: Number((at - wanted).toFixed(2)) } : {}) };
  });
}

/** Split a spoken line into caption-sized chunks, timed in proportion to their length. */
export function captionChunks(text, at, duration, maxChars = 64) {
  const sentences = String(text).trim().split(/(?<=[.!?…])\s+/).filter(Boolean);
  const chunks = [];
  for (const s of sentences) {
    if (s.length <= maxChars) { chunks.push(s); continue; }
    // Pack words up to an even target length so no chunk passes maxChars (a single longer word stays whole).
    const target = Math.ceil(s.length / Math.ceil(s.length / maxChars));
    let line = '';
    for (const w of s.split(/\s+/)) {
      if (line && line.length + 1 + w.length > target) { chunks.push(line); line = w; } else line = line ? `${line} ${w}` : w;
    }
    if (line) chunks.push(line);
  }
  const total = chunks.reduce((a, c) => a + c.length, 0) || 1;
  let t = at;
  return chunks.map((c) => { const d = (duration * c.length) / total; const r = { text: c, start: t, end: t + d }; t += d; return r; });
}
