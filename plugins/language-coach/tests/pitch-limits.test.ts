import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateF0, type PitchFrame } from "../src/pitch.ts";

const SAMPLE_RATE = 16_000;
const LENGTH = SAMPLE_RATE;

function tone(hz: number, amplitude: number): Float32Array {
  const output = new Float32Array(LENGTH);
  for (let index = 0; index < LENGTH; index++) output[index] = amplitude * Math.sin((2 * Math.PI * hz * index) / SAMPLE_RATE);
  return output;
}

function noisy(samples: Float32Array, amplitude: number): Float32Array {
  const output = Float32Array.from(samples);
  let seed = 54_321;
  for (let index = 0; index < output.length; index++) {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    output[index]! += (seed / 0x1_0000_0000 * 2 - 1) * amplitude;
  }
  return output;
}

function voiced(frames: PitchFrame[]): number[] {
  return frames.filter((frame): frame is number => frame !== null);
}

function assertAllVoicedNear(frames: PitchFrame[], expected: number, tolerance: number): void {
  assert.ok(frames.length > 0);
  frames.forEach((frame, index) => {
    if (frame === null) assert.fail(`frame ${index} is unvoiced`);
    assert.ok(Math.abs(frame - expected) <= tolerance, `${frame.toFixed(1)} Hz is not within ${tolerance} Hz of ${expected} Hz`);
  });
}

test("the -40 dBFS RMS gate silences a clean hum and passes a slightly louder one", () => {
  assert.ok(estimateF0(tone(150, 0.012)).every(frame => frame === null));
  assertAllVoicedNear(estimateF0(tone(150, 0.016)), 150, 1.5);
});

test("the search range covers 75 Hz and 390 Hz and rejects 60 Hz", () => {
  assertAllVoicedNear(estimateF0(tone(75, 0.5)), 75, 0.75);
  assertAllVoicedNear(estimateF0(tone(390, 0.5)), 390, 3.9);
  assert.ok(estimateF0(tone(60, 0.5)).every(frame => frame === null));
  assert.ok(voiced(estimateF0(tone(450, 0.5))).every(frame => frame <= 400));
});

test("a strong second harmonic over a weak fundamental still reads the fundamental", () => {
  const second = tone(220, 0.3);
  const fundamental = tone(110, 0.09);
  const samples = second.map((value, index) => value + fundamental[index]!);
  assertAllVoicedNear(estimateF0(samples), 110, 1.1);
});

test("a voiced tone stays voiced and accurate under broadband noise", () => {
  assertAllVoicedNear(estimateF0(noisy(tone(180, 0.2), 0.06)), 180, 9);
});
