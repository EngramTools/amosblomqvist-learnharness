import type { CoachLocale } from "./judge-types.ts";
import type { ReadAloudResult } from "./read-aloud-contract.ts";
import { WEAKNESS_THRESHOLD } from "./review-schedule.ts";

export type ReviewKind = "phoneme" | "syllable";

/** One below-threshold sound found in one graded drill. */
export type WeakObservation = {
  language: CoachLocale;
  kind: ReviewKind;
  sound: string;
  /** The drill word that contained the sound, kept as the spoken-review prompt. */
  example: string;
};

export function reviewKey(language: CoachLocale, kind: ReviewKind, sound: string): string {
  return `${language}:${kind}:${sound}`;
}

/** Weak phonemes (en-US) or syllables (zh-CN) from one graded drill, once per drill and sound. */
export function weakObservations(language: CoachLocale, result: ReadAloudResult): WeakObservation[] {
  if (result.status !== "ok") return [];
  const observations = new Map<string, WeakObservation>();
  for (const word of result.words) {
    for (const phoneme of word.phonemes ?? []) {
      if (phoneme.score >= WEAKNESS_THRESHOLD) continue;
      const key = reviewKey(language, "phoneme", phoneme.phoneme);
      if (!observations.has(key)) observations.set(key, { language, kind: "phoneme", sound: phoneme.phoneme, example: word.word });
    }
    for (const syllable of word.syllables ?? []) {
      if (syllable.score >= WEAKNESS_THRESHOLD) continue;
      const key = reviewKey(language, "syllable", syllable.pinyin);
      if (!observations.has(key)) observations.set(key, { language, kind: "syllable", sound: syllable.pinyin, example: word.word });
    }
  }
  return [...observations.values()];
}

/** The weakest score for the reviewed sound; one occurrence is enough to rate the drill. */
export function scoreForReview(result: ReadAloudResult, kind: ReviewKind, sound: string): number | undefined {
  if (result.status !== "ok") return undefined;
  const scores: number[] = [];
  for (const word of result.words) {
    if (kind === "phoneme") {
      for (const phoneme of word.phonemes ?? []) if (phoneme.phoneme === sound) scores.push(phoneme.score);
    } else {
      for (const syllable of word.syllables ?? []) if (syllable.pinyin === sound) scores.push(syllable.score);
    }
  }
  return scores.length ? Math.min(...scores) : undefined;
}
