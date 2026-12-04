/** Pitch overlay computation: per-syllable or whole-phrase F0 curves from the two clips. */
import { createHash } from "node:crypto";
import type { AssessmentResult, CoachLocale, SyllableTiming } from "./judge-types.ts";
import { PitchInputError, estimateF0, normalise, parseWav16kMono, segment } from "./pitch.ts";
import type { PitchOverlay } from "./read-aloud-contract.ts";
import { expectedPronunciation } from "./pronunciation.ts";
import { splitWords } from "./read-aloud-grade.ts";

/** One syllable boundary pair aligned to the dictionary's pinyin. */
export type JudgedTiming = { pinyin: string; start: number; end: number };

function asJudged(timings: readonly SyllableTiming[]): JudgedTiming[] {
  return timings.map(timing => ({ ...timing, pinyin: "" }));
}

const NOT_PITCH_AUDIO = "The recording is not decodable 16 kHz mono PCM audio.";

/** The dictionary's pinyin syllables, flattened across words in drill order. */
export function dictionarySyllables(text: string, locale: CoachLocale): string[] {
  return splitWords(text).flatMap(word => {
    const expected = expectedPronunciation(word, locale);
    return expected.kind === "syllables" ? expected.pinyin : [];
  });
}

function isOrderedTimings(judged: readonly JudgedTiming[]): boolean {
  return judged.every((timing, index) =>
    Number.isFinite(timing.start) && Number.isFinite(timing.end)
    && timing.start < timing.end
    && (index === 0 || timing.start >= judged[index - 1]!.start),
  );
}

/**
 * The assessment's syllables as timings, aligned with the dictionary's pinyin. Only a complete,
 * ordered one-per-dictionary-syllable result counts; anything else returns null and the overlay
 * falls back to whole-phrase mode.
 */
export function alignedSyllableTimings(
  assessment: AssessmentResult,
  text: string,
  locale: CoachLocale,
): SyllableTiming[] | null {
  if (assessment.status !== "ok" || !assessment.syllables) return null;
  const expected = dictionarySyllables(text, locale);
  // A drill without dictionary pinyin has no syllables to align: the overlay stays a phrase.
  if (expected.length === 0) return null;
  if (assessment.syllables.length !== expected.length) return null;
  const judged: JudgedTiming[] = assessment.syllables.map((syllable, index) => ({
    pinyin: expected[index]!,
    start: syllable.start ?? Number.NaN,
    end: syllable.end ?? Number.NaN,
  }));
  return isOrderedTimings(judged) ? judged : null;
}

/** Timings from a #48 reference sidecar, accepted only when complete and ordered. */
export function acceptTimings(timings: SyllableTiming[] | null, text: string, locale: CoachLocale): SyllableTiming[] | null {
  const expected = dictionarySyllables(text, locale);
  // A drill without dictionary pinyin has no syllables to time.
  if (expected.length === 0) return null;
  if (timings === null || timings.length !== expected.length) return null;
  return isOrderedTimings(asJudged(timings)) ? timings : null;
}

/** Normalised semitone frames, or null when the clip is not decodable 16 kHz mono PCM. */
function decodePitchCurve(wav: Uint8Array): (number | null)[] | null {
  try {
    return normalise(estimateF0(parseWav16kMono(wav)));
  } catch (error) {
    if (error instanceof PitchInputError) return null;
    throw error;
  }
}

/** Clips are cached (the reference on disk), so their curves are cached here too: one decode per clip. */
const CURVE_CACHE_LIMIT = 8;
const curveCache = new Map<string, (number | null)[] | null>();

/** The clip's curve, decoded once per clip: the same bytes always give the same curve. */
export function pitchCurve(wav: Uint8Array): (number | null)[] | null {
  const key = createHash("sha1").update(wav).digest("hex");
  const cached = curveCache.get(key);
  if (cached !== undefined) return cached;
  const curve = decodePitchCurve(wav);
  if (curveCache.size >= CURVE_CACHE_LIMIT) curveCache.delete(curveCache.keys().next().value!);
  curveCache.set(key, curve);
  return curve;
}

function phraseOverlay(learner: (number | null)[], reference: (number | null)[] | null): PitchOverlay {
  return reference === null
    ? { mode: "phrase", learner }
    : { mode: "phrase", learner, reference };
}

/** Per-syllable rows; the reference curve rides along only when the reference clip is known. */
function syllablesOverlay(
  learner: (number | null)[],
  reference: (number | null)[] | null,
  learnerTimings: SyllableTiming[],
  referenceTimings: SyllableTiming[] | null,
  text: string,
  locale: CoachLocale,
): PitchOverlay {
  const pinyin = dictionarySyllables(text, locale);
  const learnerRows = segment(learner, learnerTimings);
  // No reference timings means no per-syllable reference curves: the key stays off, never empty.
  const referenceRows = reference === null || referenceTimings === null
    ? undefined
    : segment(reference, referenceTimings);
  return {
    mode: "syllables",
    syllables: pinyin.map((syllable, index) => {
      const row: { pinyin: string; learner: (number | null)[]; reference?: (number | null)[] } = {
        pinyin: syllable,
        learner: learnerRows[index] ?? [],
      };
      if (referenceRows) row.reference = referenceRows[index] ?? [];
      return row;
    }),
  };
}

/** Unvoiced-only clip: all null, no median, rendered as "no pitch detected". */
export function hasPitch(curve: readonly (number | null)[]): boolean {
  return curve.some(frame => frame !== null);
}

/**
 * The overlay for one graded drill: the learner's curve from its own WAV, the reference's from
 * the cached reference clip, sliced by the syllable timings each assessment produced. Never throws.
 */
export function computePitchOverlay(input: {
  learnerWav: Uint8Array;
  referenceWav?: Uint8Array;
  learnerTimings: SyllableTiming[] | null;
  referenceTimings: SyllableTiming[] | null;
  text: string;
  locale: CoachLocale;
}): PitchOverlay {
  const learner = pitchCurve(input.learnerWav);
  if (learner === null) return { mode: "unavailable", reason: NOT_PITCH_AUDIO };
  // An undecodable reference is an absent reference: the learner's own curve still shows.
  const reference = input.referenceWav ? pitchCurve(input.referenceWav) : null;
  const timings = input.learnerTimings;
  if (input.locale !== "zh-CN" || timings === null) return phraseOverlay(learner, reference);
  return syllablesOverlay(learner, reference, timings, input.referenceTimings, input.text, input.locale);
}
