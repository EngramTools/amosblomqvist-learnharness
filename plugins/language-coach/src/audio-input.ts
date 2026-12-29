import { readClip } from "./clip-store.ts";
import { RECORDING_LIMIT_MS } from "./recorder.ts";
import { isRecord } from "./json-record.ts";

/** 30 s of 16 kHz mono 16-bit PCM plus the WAV header. */
const MAX_CLIP_BYTES = (RECORDING_LIMIT_MS / 1000) * 16_000 * 2 + 44;
/** One capture quantum (4096 frames) can still land after the limit timer stopped the recorder. */
const CAPTURE_QUANTUM_BYTES = 4096 * 2;
const MAX_REQUEST_CLIP_BYTES = MAX_CLIP_BYTES + CAPTURE_QUANTUM_BYTES;
const MAX_BASE64_LENGTH = Math.ceil(MAX_REQUEST_CLIP_BYTES / 3) * 4;
const CLIP_EMPTY = "The recorded clip is empty.";
const CLIP_TOO_LONG = "The recorded clip is longer than the 30-second limit.";

function decodeWavBase64(trimmed: string): Uint8Array {
  if (!trimmed) throw new Error(CLIP_EMPTY);
  if (trimmed.length > MAX_BASE64_LENGTH) throw new Error(CLIP_TOO_LONG);
  const bytes = Buffer.from(trimmed, "base64");
  if (!bytes.length) throw new Error(CLIP_EMPTY);
  if (bytes.length > MAX_REQUEST_CLIP_BYTES) throw new Error(CLIP_TOO_LONG);
  return new Uint8Array(bytes);
}

/** Decode a base64 WAV from the settings assessment input. */
export function decodeClip(input: unknown): Uint8Array {
  if (!isRecord(input) || typeof input.wavBase64 !== "string") throw new Error("Expected a recorded WAV clip.");
  return decodeWavBase64(input.wavBase64.trim());
}

/**
 * The bytes of a saved recording: a `clip:` reference into the data directory, or the inline base64
 * that older drafts and chats hold, bounded exactly like an assess-pronunciation clip.
 */
export function readRecording(answer: unknown, dataDirectory?: string): Uint8Array {
  if (!isRecord(answer) || typeof answer.recording !== "string") throw new Error("Expected a recorded WAV clip.");
  const recording = answer.recording.trim();
  // Base64 has no colon, so anything with one is meant as a reference and is validated as one.
  if (dataDirectory !== undefined && recording.includes(":")) return readClip(dataDirectory, recording);
  return decodeWavBase64(recording);
}

const SENTENCE_TOO_LONG = "Recording is too long (30 seconds at most).";

/** A free-sentence clip: the same bounds as a read-aloud clip, with the speaking step's own too-long message. */
export function readSentenceRecording(answer: unknown): Uint8Array {
  try {
    return readRecording(answer);
  } catch (error) {
    if (error instanceof Error && error.message === CLIP_TOO_LONG) throw new Error(SENTENCE_TOO_LONG);
    throw error;
  }
}
