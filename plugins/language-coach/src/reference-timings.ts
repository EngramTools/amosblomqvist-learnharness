import fs from "node:fs";
import type { AssessmentResult, CoachLocale, PronunciationJudge, SyllableTiming } from "./judge-types.ts";
import { RECORDING_LIMIT_MS } from "./recorder.ts";
import { expectedPronunciation } from "./pronunciation.ts";
import { splitWords } from "./read-aloud-grade.ts";
import {
  acquireIndexLock,
  referenceAudioKey,
  referenceTimingsFile,
  type ReferenceAudioIdentity,
} from "./reference-audio-cache.ts";
import type { ReferenceAudioResult } from "./reference-tts.ts";
import { REFERENCE_OUTPUT_FORMAT } from "./reference-tts.ts";
import type { StoredSettings } from "./settings-store.ts";

/** 30 s of 16 kHz mono 16-bit PCM plus the WAV header — the same bound user recordings use. */
const MAX_JUDGE_CLIP_BYTES = (RECORDING_LIMIT_MS / 1000) * 16_000 * 2 + 44;

export type ReferenceJudgeId = "toneperfect" | "azure";

type TimingsSidecar = { timings: SyllableTiming[] | null };

export type ReferenceTimingsContext = {
  text: string;
  locale: CoachLocale;
  voice: string;
  pronunciation: string;
  cacheDirectory: string;
  judge: ReferenceJudgeId;
  judgeClient: PronunciationJudge;
};

function expectedSyllableCount(text: string, locale: CoachLocale): number {
  let count = 0;
  for (const word of splitWords(text)) {
    const expected = expectedPronunciation(word, locale);
    if (expected.kind === "syllables") count += expected.pinyin.length;
  }
  return count;
}

function isOrderedPair(start: number, end: number, previousStart: number): boolean {
  return Number.isFinite(start) && Number.isFinite(end) && start < end && start >= previousStart;
}

/** Accept only one finite, ordered start < end pair per expected syllable. */
export function syllableTimingsFromAssessment(
  assessment: AssessmentResult,
  expectedCount: number,
): SyllableTiming[] | null {
  if (assessment.status !== "ok" || !assessment.syllables || assessment.syllables.length !== expectedCount) return null;
  const timings: SyllableTiming[] = [];
  let previousStart = -Infinity;
  for (const syllable of assessment.syllables) {
    const start = syllable.start;
    const end = syllable.end;
    if (start === undefined || end === undefined || !isOrderedPair(start, end, previousStart)) return null;
    timings.push({ start, end });
    previousStart = start;
  }
  return timings;
}

function readSidecar(filename: string): TimingsSidecar | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(filename, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const timings = (value as Record<string, unknown>).timings;
    if (timings === null) return { timings: null };
    if (!Array.isArray(timings)) return undefined;
    const parsed: SyllableTiming[] = [];
    for (const entry of timings) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
      const row = entry as Record<string, unknown>;
      const start = row.start;
      const end = row.end;
      if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) return undefined;
      parsed.push({ start, end });
    }
    return { timings: parsed };
  } catch {
    return undefined;
  }
}

async function writeSidecar(
  directory: string,
  key: string,
  judge: ReferenceJudgeId,
  timings: SyllableTiming[] | null,
): Promise<void> {
  const release = await acquireIndexLock(directory);
  try {
    fs.writeFileSync(referenceTimingsFile(directory, key, judge), JSON.stringify({ timings }) + "\n", { mode: 0o600 });
  } finally {
    release();
  }
}

function cacheKey(identity: Omit<ReferenceAudioIdentity, "outputFormat">): string {
  return referenceAudioKey({ ...identity, outputFormat: REFERENCE_OUTPUT_FORMAT });
}

export function referenceJudgeFor(settings: StoredSettings, locale: CoachLocale): ReferenceJudgeId {
  if (locale === "zh-CN" && (settings.tonePerfectKey ?? "").trim()) return "toneperfect";
  return "azure";
}

/** Loads cached timings, assesses the clip once on a miss, and validates against dictionary syllables. */
export async function resolveReferenceTimings(
  audio: Uint8Array,
  context: ReferenceTimingsContext,
): Promise<SyllableTiming[] | null> {
  const expectedCount = expectedSyllableCount(context.text, context.locale);
  if (expectedCount === 0) return null;

  const key = cacheKey({
    voice: context.voice,
    text: context.text,
    pronunciation: context.pronunciation,
  });
  const sidecar = referenceTimingsFile(context.cacheDirectory, key, context.judge);
  const cached = readSidecar(sidecar);
  if (cached) return cached.timings;

  if (audio.length > MAX_JUDGE_CLIP_BYTES) return null;

  const assessed = await context.judgeClient.assess(audio, context.text, context.locale);
  if (assessed.status === "unavailable") return null;
  const timings = syllableTimingsFromAssessment(assessed, expectedCount);
  try {
    await writeSidecar(context.cacheDirectory, key, context.judge, timings);
  } catch {
    // Playback still works when the cache directory is unavailable.
  }
  return timings;
}

export async function attachReferenceTimings(
  result: ReferenceAudioResult,
  context: ReferenceTimingsContext,
): Promise<ReferenceAudioResult> {
  if (result.status !== "ok" || context.locale !== "zh-CN") return result;
  const timings = await resolveReferenceTimings(Buffer.from(result.audioBase64, "base64"), context);
  return { ...result, timings };
}