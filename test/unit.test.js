import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import sharp from 'sharp';
import { zoomsFromClicks } from '../src/video.js';
import { marksSvg, annotateImage } from '../src/annotate.js';
import { parseCombo } from '../src/helper.js';
import { COMMANDS, VERIFIED_SETTINGS, handoff, settingsSet } from '../src/cleanshot.js';

test('zoomsFromClicks merges nearby clicks and separates distant ones', () => {
  const z = zoomsFromClicks([{ t: 2, x: 100, y: 100 }, { t: 2.8, x: 140, y: 110 }, { t: 6, x: 900, y: 500 }], { width: 1200, duration: 10 });
  assert.equal(z.length, 2);
  assert.ok(z[0].end >= 4.3 && z[0].start < 2);
  assert.ok(z[1].start >= z[0].end);
});

test('zoomsFromClicks clamps to the clip', () => {
  const z = zoomsFromClicks([{ t: 0.1, x: 5, y: 5 }, { t: 9.9, x: 800, y: 5 }], { width: 1000, duration: 10 });
  assert.equal(z[0].start, 0);
  assert.equal(z.at(-1).end, 10);
});

test('marksSvg renders every vector type and rejects unknown ones', () => {
  const svg = marksSvg([
    { type: 'arrow', from: [0, 0], to: [50, 50] }, { type: 'rect', x: 1, y: 1, width: 9, height: 9 },
    { type: 'callout', x: 10, y: 10, text: 'a <b>', target: [90, 90] }, { type: 'step', x: 5, y: 5 }, { type: 'step', x: 9, y: 9 },
    { type: 'spotlight', x: 0, y: 0, width: 10, height: 10 }, { type: 'highlight', x: 0, y: 0, width: 4, height: 4 },
  ], 100, 100);
  assert.match(svg, /&lt;b&gt;/);
  assert.match(svg, />1<\/text>.*>2<\/text>/s);
  assert.throws(() => marksSvg([{ type: 'sparkles' }], 10, 10), /Unknown annotation type/);
});

test('annotateImage writes a framed, annotated PNG', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'demoreel-test-'));
  const src = path.join(dir, 'in.png');
  await sharp({ create: { width: 300, height: 200, channels: 3, background: '#eee' } }).png().toFile(src);
  const r = await annotateImage({ input: src, annotations: [{ type: 'blur', x: 10, y: 10, width: 50, height: 30 }, { type: 'text', x: 20, y: 100, text: 'hi' }], background: { gradient: 'ocean', padding: 20 } });
  assert.equal(r.width, 340); assert.equal(r.height, 240);
  assert.equal((await sharp(r.file).metadata()).width, 340);
  await fs.rm(dir, { recursive: true });
});

test('parseCombo', () => {
  assert.deepEqual(parseCombo('cmd+shift+p'), { code: 35, mods: 'cmd+shift' });
  assert.deepEqual(parseCombo('Return'), { code: 36, mods: '' });
  assert.throws(() => parseCombo('cmd+nope'));
});

test('command table covers the documented API', () => {
  for (const c of ['record-screen', 'capture-area', 'scrolling-capture', 'open-annotate', 'pin', 'capture-text', 'hide-desktop-icons']) assert.ok(c in COMMANDS, c);
  assert.ok('showKeystrokes' in VERIFIED_SETTINGS);
});

test('handoff copies files out of permission-gated folders', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'demoreel-test-'));
  const src = path.join(dir, 'pic.png');
  await fs.writeFile(src, 'x');
  const dest = await handoff(src);
  assert.notEqual(dest, src);
  assert.match(dest, /\.demoreel\/handoff\/pic\.png$/);
  assert.equal(await handoff(dest), dest);
  await fs.rm(dir, { recursive: true }); await fs.rm(dest);
});

test('settingsSet refuses sensitive and unverified keys before touching anything', async () => {
  await assert.rejects(settingsSet({ licenseKey: 'x' }), /Refusing/);
  await assert.rejects(settingsSet({ someGuess: true }), /not a verified setting/);
});

test('polishVideo adds a caption band under a framed picture', async (t) => {
  const { execFileSync } = await import('node:child_process');
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { return t.skip('ffmpeg not installed'); }
  const { polishVideo, probe } = await import('../src/video.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'demoreel-test-'));
  const src = path.join(dir, 'in.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x200:rate=30:duration=2', '-pix_fmt', 'yuv420p', src]);
  const plain = await polishVideo({ input: src, output: path.join(dir, 'a.mp4'), background: { padding: 20 } });
  assert.equal(plain.width, 360); assert.equal(plain.height, 240);
  const capped = await polishVideo({
    input: src, output: path.join(dir, 'b.mp4'), background: { padding: 20 },
    captions: [{ text: 'hello', start: 0.2, end: 1.5 }], zooms: [{ start: 0.2, end: 1.5, x: 100, y: 80 }],
    annotations: [{ type: 'pixelate', x: 10, y: 10, width: 60, height: 40, start: 0, end: 2 }],
  });
  assert.equal(capped.width, 360); assert.ok(capped.height > 240, 'caption band adds height');
  assert.equal(capped.zooms, 1);
  assert.ok((await probe(capped.file)).duration > 1.8);
  await fs.rm(dir, { recursive: true });
});

test('layoutLines keeps lines from talking over each other', async () => {
  const { layoutLines } = await import('../src/voice.js');
  const l = layoutLines([{ at: 1, duration: 3 }, { at: 2, duration: 1 }, { duration: 1 }, { at: 10, duration: 1 }]);
  assert.equal(l[0].at, 1);
  assert.equal(l[1].at, 4.25); assert.equal(l[1].shifted, 2.25);
  assert.equal(l[2].at, 5.5);
  assert.equal(l[3].at, 10); assert.equal(l[3].shifted, undefined);
});

test('captionChunks splits long lines and spreads the time', async () => {
  const { captionChunks } = await import('../src/voice.js');
  const c = captionChunks('Open the dashboard. Then click the big blue Publish button in the top right corner of the editor to go live.', 2, 6);
  assert.ok(c.length >= 3);
  assert.equal(c[0].start, 2); assert.ok(Math.abs(c.at(-1).end - 8) < 1e-9);
  assert.ok(c.every((x) => x.text.length <= 64));
});

test('captionChunks never exceeds maxChars when word lengths are uneven', async () => {
  const { captionChunks } = await import('../src/voice.js');
  const line = 'a a a a a a a a a a a a a a a a a a a a internationalization configuration documentation authentication';
  const c = captionChunks(line, 0, 4);
  assert.ok(c.every((x) => x.text.length <= 64), c.map((x) => x.text.length).join(','));
  assert.equal(c.map((x) => x.text).join(' '), line);
  assert.ok(Math.abs(c.at(-1).end - 4) < 1e-9);
});

test('voice providers: key handling, request shape, no key in errors', async (t) => {
  const voice = await import('../src/voice.js');
  const saved = { ...process.env }, realFetch = globalThis.fetch;
  t.after(() => { process.env = saved; globalThis.fetch = realFetch; });
  for (const k of ['ELEVENLABS_API_KEY', 'XI_API_KEY', 'OPENAI_API_KEY', 'DEMOREEL_OPENAI_API_KEY', 'OPENAI_BASE_URL', 'DEMOREEL_OPENAI_BASE_URL', 'DEMOREEL_TTS_PROVIDER']) delete process.env[k];
  assert.equal(voice.pickProvider().id, 'system');
  assert.throws(() => voice.pickProvider('elevenlabs'), /ELEVENLABS_API_KEY/);
  assert.throws(() => voice.pickProvider('nope'), /Unknown voice provider/);
  process.env.OPENAI_API_KEY = 'sk-test-openai';
  assert.equal(voice.pickProvider().id, 'openai');
  process.env.ELEVENLABS_API_KEY = 'xi-test-secret';
  assert.equal(voice.pickProvider().id, 'elevenlabs');
  assert.equal(JSON.stringify(voice.providerStatus()).includes('xi-test-secret'), false);

  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/v1/voices')) return new Response(JSON.stringify({ voices: [{ voice_id: 'abcdefghij0123456789', name: 'Rachel', category: 'premade', labels: {} }] }));
    return new Response(JSON.stringify({ detail: { status: 'invalid_api_key', message: 'Invalid API key' } }), { status: 401 });
  };
  const err = await voice.synthesize({ text: `unit test ${Date.now()}`, voice: 'rachel' }).catch((e) => e);
  assert.match(err.message, /ElevenLabs refused the API key \(401\)/);
  assert.equal(err.message.includes('xi-test-secret'), false);
  const tts = calls.find((c) => c.url.includes('/text-to-speech/'));
  assert.match(tts.url, /text-to-speech\/abcdefghij0123456789\?output_format=mp3/);
  assert.equal(tts.init.headers['xi-api-key'], 'xi-test-secret');
  assert.equal(JSON.parse(tts.init.body).model_id, 'eleven_multilingual_v2');

  calls.length = 0;
  await voice.synthesize({ text: `unit test ${Date.now()}`, provider: 'openai', instructions: 'calm', speed: 1.1 }).catch(() => {});
  assert.equal(calls[0].url, 'https://api.openai.com/v1/audio/speech');
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test-openai');
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: 'gpt-4o-mini-tts', voice: 'alloy', input: JSON.parse(calls[0].init.body).input, response_format: 'mp3', speed: 1.1, instructions: 'calm' });
  process.env.OPENAI_BASE_URL = 'http://localhost:8880/v1/';
  calls.length = 0;
  await voice.synthesize({ text: `unit test ${Date.now()}`, provider: 'openai' }).catch(() => {});
  assert.equal(calls[0].url, 'http://localhost:8880/v1/audio/speech');
});

test('polishVideo mixes a ducked voice-over, adds captions and holds the last frame', async (t) => {
  const { execFileSync } = await import('node:child_process');
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); execFileSync('say', ['-v', '?'], { stdio: 'ignore' }); } catch { return t.skip('ffmpeg or macOS say not available'); }
  const { polishVideo, probe } = await import('../src/video.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'demoreel-test-'));
  const src = path.join(dir, 'in.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x200:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-pix_fmt', 'yuv420p', '-shortest', src]);
  const r = await polishVideo({
    input: src, output: path.join(dir, 'v.mp4'), background: { padding: 20 }, intro: { title: 'Hi', duration: 1 },
    voiceover: { provider: 'system', captions: true, segments: [{ text: 'This is a narrated demo.', start: 0.2 }, { text: 'It keeps talking after the picture ends, so the last frame is held.' }] },
  });
  assert.equal(r.voiceover.provider, 'system');
  assert.equal(r.voiceover.lines.length, 2);
  assert.ok(r.voiceover.lines[0].at >= 1.2, 'line starts after the intro');
  assert.ok(r.voiceover.heldLastFrameFor > 0);
  assert.ok(r.height > 240, 'narration captions add a band');
  const out = await probe(r.file);
  assert.equal(out.audioStreams, 1);
  const end = r.voiceover.lines.at(-1);
  assert.ok(out.duration >= end.at + end.duration, `video (${out.duration}s) outlasts the narration`);
  const gif = await polishVideo({ input: src, output: path.join(dir, 'v.gif'), voiceover: { provider: 'system', script: 'unused' } });
  assert.match(gif.warnings[0], /no sound/);
  await fs.rm(dir, { recursive: true });
});

test('performActions waits for a narrated step to finish its line', async () => {
  const { performActions } = await import('../src/actions.js');
  const t0 = Date.now();
  const tl = await performActions([{ do: 'wait', ms: 50, say: 'Hello there' }, { do: 'wait', ms: 10 }], { speech: [{ duration: 0.4 }] });
  assert.ok(Date.now() - t0 >= 650, 'second step waited for the line plus a short gap');
  assert.equal(tl.length, 1);
  assert.deepEqual({ do: tl[0].do, text: tl[0].text, duration: tl[0].duration }, { do: 'say', text: 'Hello there', duration: 0.4 });
});
