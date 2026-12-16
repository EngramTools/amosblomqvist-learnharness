import { createHash } from "node:crypto";
import type { CoachLocale } from "./judge-types.ts";
import { readCachedReferenceAudio, writeCachedReferenceAudio } from "./reference-audio-cache.ts";
import {
  MISSING_KEY,
  MISSING_REGION,
  endpointFor,
  requestAzureAudio,
  unavailable,
  type ReferenceAudioUnavailable,
  type ReferenceTtsRuntime,
} from "./reference-tts.ts";

/** A whole passage takes longer to synthesize than a phrase. */
export const PASSAGE_TTS_TIMEOUT_MS = 30_000;
export const PASSAGE_MAX_CHARACTERS = 2_000;
export const PASSAGE_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";

const CONTENT_TYPE = "audio/mpeg";

export type PassageAudioOk = { status: "ok"; audioBase64: string; contentType: string; voice: string; cached: boolean };
export type PassageAudioResult = PassageAudioOk | ReferenceAudioUnavailable;

export type PassageTtsOptions = ReferenceTtsRuntime & {
  subscriptionKey: string;
  region: string;
  voice: string;
  text: string;
  locale: CoachLocale;
  cacheDirectory: string;
};

const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function ok(audio: Uint8Array, voice: string, cached: boolean, contentType = CONTENT_TYPE): PassageAudioOk {
  return { status: "ok", audioBase64: Buffer.from(audio).toString("base64"), contentType, voice, cached };
}

/** Plain SSML, no forced phonemes: the voice reads the passage as written. */
function ssmlFor(options: PassageTtsOptions): string {
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${options.locale}">`
    + `<voice name="${escapeXml(options.voice)}">${escapeXml(options.text)}</voice></speak>`;
}

/** Synthesize a passage with Azure neural text-to-speech, cached by voice, text and output format. */
export async function synthesizePassage(options: PassageTtsOptions): Promise<PassageAudioResult> {
  const subscriptionKey = options.subscriptionKey.trim();
  const region = options.region.trim();
  if (!subscriptionKey) return unavailable(MISSING_KEY);
  if (!region) return unavailable(MISSING_REGION);
  if (!/^[a-z0-9]+$/.test(region)) return unavailable("Invalid Azure Speech region.");
  if (!options.text.trim()) return unavailable("The passage has no text to play.");
  if (options.text.length > PASSAGE_MAX_CHARACTERS) {
    return unavailable(`The passage is longer than ${PASSAGE_MAX_CHARACTERS} characters.`);
  }
  const key = createHash("sha256")
    .update(JSON.stringify([options.voice, options.text, PASSAGE_OUTPUT_FORMAT]))
    .digest("hex");
  const cached = readCachedReferenceAudio(options.cacheDirectory, key);
  if (cached) return ok(cached.audio, options.voice, true, cached.contentType);

  const audio = await requestAzureAudio({
    endpoint: endpointFor(region, options.endpointBase),
    subscriptionKey,
    ssml: ssmlFor(options),
    outputFormat: PASSAGE_OUTPUT_FORMAT,
    accept: CONTENT_TYPE,
    audioName: "passage audio",
    timeoutMs: options.timeoutMs ?? PASSAGE_TTS_TIMEOUT_MS,
    fetch: options.fetch ?? fetch,
  });
  if (audio.status !== "ok") return audio;
  try {
    await writeCachedReferenceAudio({
      directory: options.cacheDirectory,
      key,
      audio: audio.audio,
      contentType: CONTENT_TYPE,
      maxEntries: options.maxCacheEntries,
    });
  } catch {
    // Playback is still useful when the cache directory is unavailable.
  }
  return ok(audio.audio, options.voice, false);
}
