/** Pitch (F0) extraction from 16 kHz mono WAV audio, semitone normalisation and syllable slicing. */

const SAMPLE_RATE = 16_000;
const WINDOW_SAMPLES = 640;
const HOP_SAMPLES = 160;
const MIN_HZ = 70;
const MAX_HZ = 400;
const YIN_THRESHOLD = 0.15;
const SILENCE_RMS = 0.01;
const MIN_TAU = Math.floor(SAMPLE_RATE / MAX_HZ);
const MAX_TAU = Math.ceil(SAMPLE_RATE / MIN_HZ);
/** Leave room for the longest lag inside the 40 ms frame, so a frame never reads past its own window. */
const COMPARISON_SAMPLES = WINDOW_SAMPLES - MAX_TAU;

/** Hz per frame, or null where the frame is silent or has no periodic structure. */
export type PitchFrame = number | null;

/** Syllable boundaries in seconds from the start of the clip. */
export type SyllableTiming = {
  start: number;
  end: number;
};

/** Input that cannot be decoded as 16 kHz mono 16-bit PCM WAV. */
export class PitchInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PitchInputError";
  }
}

type WavFormat = {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
};

type PcmChunk = {
  format: WavFormat;
  offset: number;
  size: number;
};

/** Decode the PCM samples of a WAV produced by `encodeWav16kMono`. */
export function parseWav16kMono(wav: Uint8Array): Float32Array {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const chunk = findPcmChunk(view);
  validateFormat(chunk.format);
  const available = Math.max(0, Math.min(chunk.size, view.byteLength - chunk.offset));
  return decodePcm16(view, chunk.offset, Math.floor(available / 2));
}

function findPcmChunk(view: DataView): PcmChunk {
  assertRiffWave(view);
  let format: WavFormat | undefined;
  let offset = 12;
  while (offset + 8 <= view.byteLength) {
    const id = fourCC(view, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") format = readFormat(view, body, size);
    if (id === "data") return pcmChunk(format, body, size);
    offset = body + size + (size % 2);
  }
  throw new PitchInputError("The WAV file has no data chunk.");
}

function pcmChunk(format: WavFormat | undefined, offset: number, size: number): PcmChunk {
  if (!format) throw new PitchInputError("The WAV file has no format chunk before its data chunk.");
  return { format, offset, size };
}

function assertRiffWave(view: DataView): void {
  if (view.byteLength < 12 || fourCC(view, 0) !== "RIFF" || fourCC(view, 8) !== "WAVE") {
    throw new PitchInputError("Expected a RIFF/WAVE audio file.");
  }
}

function fourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function readFormat(view: DataView, offset: number, size: number): WavFormat {
  if (size < 16 || offset + 16 > view.byteLength) throw new PitchInputError("The WAV format chunk is truncated.");
  return {
    audioFormat: view.getUint16(offset, true),
    channels: view.getUint16(offset + 2, true),
    sampleRate: view.getUint32(offset + 4, true),
    bitsPerSample: view.getUint16(offset + 14, true),
  };
}

function validateFormat(format: WavFormat): void {
  if (format.audioFormat !== 1) throw new PitchInputError("Only PCM WAV audio is supported.");
  if (format.bitsPerSample !== 16) throw new PitchInputError("Only 16-bit PCM WAV audio is supported.");
  if (format.channels !== 1) throw new PitchInputError("Only mono WAV audio is supported.");
  if (format.sampleRate !== SAMPLE_RATE) throw new PitchInputError("Only 16 kHz WAV audio is supported.");
}

function decodePcm16(view: DataView, offset: number, count: number): Float32Array {
  const samples = new Float32Array(count);
  for (let index = 0; index < count; index++) samples[index] = view.getInt16(offset + index * 2, true) / 0x8000;
  return samples;
}

/** Estimate F0 once per 10 ms hop; only frames whose whole 40 ms window fits in the clip are returned. */
export function estimateF0(samples: Float32Array): PitchFrame[] {
  const count = samples.length < WINDOW_SAMPLES ? 0 : Math.floor((samples.length - WINDOW_SAMPLES) / HOP_SAMPLES) + 1;
  const frames: PitchFrame[] = new Array(count);
  for (let index = 0; index < count; index++) frames[index] = estimateFrame(samples, index * HOP_SAMPLES);
  return frames;
}

function estimateFrame(samples: Float32Array, start: number): PitchFrame {
  if (rootMeanSquare(samples, start) < SILENCE_RMS) return null;
  const period = yinPeriod(samples, start);
  return period === null ? null : SAMPLE_RATE / period;
}

function rootMeanSquare(samples: Float32Array, start: number): number {
  let sum = 0;
  for (let index = 0; index < WINDOW_SAMPLES; index++) {
    const value = samples[start + index]!;
    sum += value * value;
  }
  return Math.sqrt(sum / WINDOW_SAMPLES);
}

/** YIN's first cumulative-mean-normalised dip below the threshold, refined to a fractional period. */
function yinPeriod(samples: Float32Array, start: number): number | null {
  const normalised = cumulativeMeanNormalised(differenceFunction(samples, start));
  const tau = firstDipBelowThreshold(normalised);
  return tau === null ? null : refinePeriod(normalised, tau);
}

function differenceFunction(samples: Float32Array, start: number): Float64Array {
  const difference = new Float64Array(MAX_TAU + 1);
  for (let tau = 1; tau <= MAX_TAU; tau++) {
    let sum = 0;
    for (let index = 0; index < COMPARISON_SAMPLES; index++) {
      const delta = samples[start + index]! - samples[start + index + tau]!;
      sum += delta * delta;
    }
    difference[tau] = sum;
  }
  return difference;
}

function cumulativeMeanNormalised(difference: Float64Array): Float64Array {
  const normalised = new Float64Array(difference.length);
  normalised[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau < difference.length; tau++) {
    runningSum += difference[tau]!;
    normalised[tau] = runningSum === 0 ? 1 : (difference[tau]! * tau) / runningSum;
  }
  return normalised;
}

function firstDipBelowThreshold(normalised: Float64Array): number | null {
  for (let tau = MIN_TAU; tau <= MAX_TAU; tau++) {
    if (normalised[tau]! < YIN_THRESHOLD) return descendToLocalMinimum(normalised, tau);
  }
  return null;
}

function descendToLocalMinimum(normalised: Float64Array, start: number): number {
  let tau = start;
  while (tau < MAX_TAU && normalised[tau + 1]! < normalised[tau]!) tau++;
  return tau;
}

function refinePeriod(normalised: Float64Array, tau: number): number {
  if (tau <= MIN_TAU || tau >= MAX_TAU) return tau;
  const previous = normalised[tau - 1]!;
  const current = normalised[tau]!;
  const next = normalised[tau + 1]!;
  const denominator = 2 * (previous - 2 * current + next);
  if (denominator <= 0) return tau;
  const shift = (previous - next) / denominator;
  return tau + Math.max(-0.5, Math.min(0.5, shift));
}

/** Semitones from the clip's median voiced F0, rounded to 0.1; unvoiced frames stay null. */
export function normalise(frames: readonly PitchFrame[]): PitchFrame[] {
  const voiced = frames.filter((frame): frame is number => frame !== null);
  if (voiced.length === 0) return frames.map(() => null);
  const median = medianOf(voiced);
  return frames.map(frame => {
    if (frame === null) return null;
    return Math.round(12 * Math.log2(frame / median) * 10) / 10 || 0;
  });
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

/** Group frames by syllable, assigning a frame by its centre time and dropping frames outside every timing. */
export function segment(frames: readonly PitchFrame[], timings: readonly SyllableTiming[]): PitchFrame[][] {
  const segments: PitchFrame[][] = timings.map(() => []);
  frames.forEach((frame, index) => {
    const centre = (index * HOP_SAMPLES + WINDOW_SAMPLES / 2) / SAMPLE_RATE;
    const syllable = timings.findIndex(timing => centre >= timing.start && centre < timing.end);
    if (syllable >= 0) segments[syllable]!.push(frame);
  });
  return segments;
}
