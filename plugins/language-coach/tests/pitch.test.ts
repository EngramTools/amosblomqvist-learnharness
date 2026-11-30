import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateF0, normalise, parseWav16kMono, PitchInputError, segment, type PitchFrame } from "../src/pitch.ts";
import { encodeWav16kMono } from "../src/wav-encoder.ts";

const SAMPLE_RATE = 16_000;
const HOP_SAMPLES = 160;
const WINDOW_SAMPLES = 640;
const SILENCE_PADDING = SAMPLE_RATE / 2;
const SWEEP_LENGTH = SAMPLE_RATE;
const PCM_SAMPLES = new Float32Array([0, 0.5, -0.25, 0.125, -1, 1, -0.001]);

function sweep(startHz: number, endHz: number, length: number): Float32Array {
  const output = new Float32Array(length);
  const seconds = length / SAMPLE_RATE;
  const slope = (endHz - startHz) / seconds;
  for (let index = 0; index < length; index++) {
    const time = index / SAMPLE_RATE;
    output[index] = 0.5 * Math.sin(2 * Math.PI * (startHz * time + (slope * time * time) / 2));
  }
  return output;
}

function padSilence(samples: Float32Array, padding: number): Float32Array {
  const padded = new Float32Array(samples.length + 2 * padding);
  padded.set(samples, padding);
  return padded;
}

function speechLike(length: number): Float32Array {
  const output = new Float32Array(length);
  for (let index = 0; index < length; index++) {
    const time = index / SAMPLE_RATE;
    const phase = 2 * Math.PI * (150 * time + (30 / (2 * Math.PI)) * (Math.cos(2 * Math.PI * time) - 1));
    output[index] = harmonicWave(phase);
  }
  return output;
}

function harmonicWave(phase: number): number {
  let value = 0;
  for (let harmonic = 1; harmonic <= 5; harmonic++) value += Math.sin(harmonic * phase) / harmonic;
  return value * 0.25;
}

function quietNoise(length: number): Float32Array {
  const output = new Float32Array(length);
  let seed = 12_345;
  for (let index = 0; index < length; index++) {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    output[index] = (seed / 0x1_0000_0000 * 2 - 1) * 0.002;
  }
  return output;
}

function frameCentreSamples(index: number): number {
  return index * HOP_SAMPLES + WINDOW_SAMPLES / 2;
}

function assertSweep(frames: PitchFrame[], startHz: number, endHz: number): void {
  const first = Math.ceil(SILENCE_PADDING / HOP_SAMPLES);
  const last = Math.floor((SILENCE_PADDING + SWEEP_LENGTH - WINDOW_SAMPLES) / HOP_SAMPLES);
  const inside = frames.slice(first, last + 1);
  const voiced = inside.filter((frame): frame is number => frame !== null);
  assert.ok(voiced.length >= inside.length * 0.9, `${voiced.length} of ${inside.length} sweep frames voiced`);
  inside.forEach((frame, offset) => {
    if (frame === null) return;
    const centre = frameCentreSamples(first + offset) - SILENCE_PADDING;
    const seconds = SWEEP_LENGTH / SAMPLE_RATE;
    const expected = startHz + ((endHz - startHz) * centre) / SAMPLE_RATE / seconds;
    assert.ok(Math.abs(frame - expected) <= expected * 0.1, `${frame.toFixed(1)} Hz is not within 10% of ${expected.toFixed(1)} Hz`);
  });
}

function assertSilent(frames: PitchFrame[], first: number, last: number): void {
  for (let index = first; index <= last; index++) assert.equal(frames[index], null, `frame ${index} is voiced`);
}

function ascii(text: string): Uint8Array {
  return Uint8Array.from(text, character => character.charCodeAt(0));
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function withListChunk(wav: Uint8Array): Uint8Array {
  const payload = ascii("INFOname");
  const list = new Uint8Array(8 + payload.length);
  list.set(ascii("LIST"), 0);
  viewOf(list).setUint32(4, payload.length, true);
  list.set(payload, 8);
  const combined = new Uint8Array(wav.length + list.length);
  combined.set(wav.subarray(0, 36), 0);
  combined.set(list, 36);
  combined.set(wav.subarray(36), 36 + list.length);
  viewOf(combined).setUint32(4, combined.length - 8, true);
  return combined;
}

test("estimateF0 tracks a padded sweep with one value per hop", () => {
  for (const [startHz, endHz] of [[100, 200], [200, 100]] as const) {
    const frames = estimateF0(padSilence(sweep(startHz, endHz, SWEEP_LENGTH), SILENCE_PADDING));
    assert.equal(frames.length, Math.floor((SWEEP_LENGTH + 2 * SILENCE_PADDING - WINDOW_SAMPLES) / HOP_SAMPLES) + 1);
    assertSweep(frames, startHz, endHz);
    assertSilent(frames, 0, Math.floor((SILENCE_PADDING - WINDOW_SAMPLES) / HOP_SAMPLES));
    assertSilent(frames, Math.ceil((SILENCE_PADDING + SWEEP_LENGTH) / HOP_SAMPLES), frames.length - 1);
  }
});

test("silence and quiet noise produce only unvoiced frames", () => {
  for (const samples of [new Float32Array(SAMPLE_RATE), quietNoise(SAMPLE_RATE)]) {
    const frames = estimateF0(samples);
    assert.ok(frames.length > 0);
    assert.ok(frames.every(frame => frame === null));
  }
});

test("a speech-like harmonic contour stays voiced and accurate", () => {
  const frames = estimateF0(speechLike(SAMPLE_RATE));
  assert.equal(frames.length, Math.floor((SAMPLE_RATE - WINDOW_SAMPLES) / HOP_SAMPLES) + 1);
  frames.forEach((frame, index) => {
    if (frame === null) assert.fail(`frame ${index} is unvoiced`);
    const time = frameCentreSamples(index) / SAMPLE_RATE;
    const expected = 150 - 30 * Math.sin(2 * Math.PI * time);
    assert.ok(Math.abs(frame - expected) <= expected * 0.1, `${frame.toFixed(1)} Hz is not within 10% of ${expected.toFixed(1)} Hz`);
  });
});

test("normalise centres voiced frames on the clip median and rounds to 0.1", () => {
  assert.deepEqual(normalise([100, null, 200, 400, null]), [-12, null, 0, 12, null]);
  assert.deepEqual(normalise([100, 300]), [-12, 7]);
  assert.deepEqual(normalise([200, 200, 300]), [0, 0, 7]);
});

test("normalise keeps an all-unvoiced track unvoiced", () => {
  assert.deepEqual(normalise([null, null, null]), [null, null, null]);
});

test("segment assigns frames by centre time and drops frames outside every syllable", () => {
  const frames: PitchFrame[] = [0, 1, 2, null, 4, 5, 6, 7, 8, 9, 10, null, 12, 13, null, 15, 16, 17, 18, 19, 20, null, null, 99];
  const segments = segment(frames, [
    { start: 0.03, end: 0.08 },
    { start: 0.13, end: 0.18 },
    { start: 0.23, end: 0.25 },
  ]);
  assert.deepEqual(segments, [[1, 2, null, 4, 5], [null, 12, 13, null, 15], [null, null]]);
  assert.deepEqual(segment([1, 2], [{ start: 0.5, end: 0.51 }]), [[]]);
});

test("parseWav16kMono round-trips the production encoder's samples", () => {
  const parsed = parseWav16kMono(encodeWav16kMono(PCM_SAMPLES, SAMPLE_RATE));
  assert.equal(parsed.length, PCM_SAMPLES.length);
  parsed.forEach((sample, index) => assert.ok(Math.abs(sample - PCM_SAMPLES[index]!) <= 1 / 0x8000));
});

test("parseWav16kMono skips a LIST chunk before data", () => {
  const wav = encodeWav16kMono(PCM_SAMPLES, SAMPLE_RATE);
  assert.deepEqual(parseWav16kMono(withListChunk(wav)), parseWav16kMono(wav));
});

test("parseWav16kMono clamps a data size larger than the file", () => {
  const wav = encodeWav16kMono(PCM_SAMPLES, SAMPLE_RATE);
  const oversized = wav.slice();
  const view = viewOf(oversized);
  view.setUint32(40, view.getUint32(40, true) + 1024, true);
  assert.deepEqual(parseWav16kMono(oversized), parseWav16kMono(wav));
});

test("parseWav16kMono rejects unsupported audio with PitchInputError", () => {
  const changes = [
    (view: DataView) => view.setUint16(20, 3, true),
    (view: DataView) => view.setUint16(34, 8, true),
    (view: DataView) => view.setUint16(22, 2, true),
    (view: DataView) => view.setUint32(24, 44_100, true),
  ];
  for (const change of changes) {
    const wav = encodeWav16kMono(PCM_SAMPLES, SAMPLE_RATE);
    change(viewOf(wav));
    assert.throws(() => parseWav16kMono(wav), PitchInputError);
  }
});
