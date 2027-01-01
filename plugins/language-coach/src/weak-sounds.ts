import { isSubstitution } from "./heard-sounds.ts";
import type { CoachLocale } from "./judge-types.ts";
import type { ReadAloudResult, WordScore } from "./read-aloud-contract.ts";
import { WEAKNESS_THRESHOLD } from "./review-schedule.ts";

export type ReviewKind = "phoneme" | "syllable";

/** Long enough for any dictionary word, short enough that one word cannot become a paragraph. */
export const REVIEW_TEXT_MAX_LENGTH = 80;

/** Externally sourced drill text as one line, with control and format characters turned into spaces. */
function cleanReviewText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
}

/** Bound externally sourced drill text to one short line before it is stored or shown to a model. */
export function safeReviewText(text: string): string {
  return Array.from(cleanReviewText(text)).slice(0, REVIEW_TEXT_MAX_LENGTH).join("");
}

/**
 * The text a weak sound is reviewed with. A word that fits is kept whole. An unspaced Mandarin passage
 * is one over-long token, so only the character carrying the weak syllable is kept; a sound that cannot
 * be located in a token that long is not recorded, because a cut-off example could never be reviewed.
 */
function exampleFor(word: WordScore, syllableIndex?: number): string | undefined {
  const characters = Array.from(cleanReviewText(word.word));
  if (characters.length === 0) return undefined;
  if (characters.length <= REVIEW_TEXT_MAX_LENGTH) return characters.join("");
  if (syllableIndex === undefined) return undefined;
  const han = characters.filter(character => /\p{Script=Han}/u.test(character));
  return han.length === word.syllables?.length ? han[syllableIndex] : undefined;
}

/** One weak sound (low score, or heard as something else) found in one graded drill. */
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

type SoundEvidence = { kind: ReviewKind; sound: string; score: number; wrong: boolean; example: string | undefined };

/** The sounds of one word, in spoken order; `wrong` means the judge heard something else. */
function soundsOf(word: WordScore): SoundEvidence[] {
  const expected = (word.phonemes ?? []).map(phoneme => phoneme.phoneme);
  const phonemes = (word.phonemes ?? []).map((phoneme, index) => ({
    kind: "phoneme" as const,
    sound: phoneme.phoneme,
    score: phoneme.score,
    wrong: isSubstitution(phoneme.phoneme, phoneme.heard, expected.slice(index + 1), expected[index - 1]),
    example: exampleFor(word),
  }));
  // An unscored syllable is not evidence of anything: record nothing for it, never a zero.
  const syllables = (word.syllables ?? []).flatMap((syllable, index) => {
    if (syllable.score === undefined) return [];
    return [{ kind: "syllable" as const, sound: syllable.pinyin, score: syllable.score, wrong: syllable.wrong !== undefined, example: exampleFor(word, index) }];
  });
  return [...phonemes, ...syllables];
}

/** Weak phonemes (en-US) or syllables (zh-CN) from one graded drill, once per drill and sound. */
export function weakObservations(language: CoachLocale, result: ReadAloudResult): WeakObservation[] {
  if (result.status !== "ok") return [];
  const observations = new Map<string, WeakObservation>();
  for (const { kind, sound, score, wrong, example } of result.words.flatMap(soundsOf)) {
    const key = reviewKey(language, kind, sound);
    if ((score < WEAKNESS_THRESHOLD || wrong) && example !== undefined && !observations.has(key)) observations.set(key, { language, kind, sound, example });
  }
  return [...observations.values()];
}

/** Every occurrence of the reviewed sound in the drill. */
function occurrences(result: ReadAloudResult, kind: ReviewKind, sound: string): SoundEvidence[] {
  if (result.status !== "ok") return [];
  return result.words.flatMap(soundsOf).filter(entry => entry.kind === kind && entry.sound === sound);
}

/** The weakest score for the reviewed sound; one occurrence is enough to rate the drill. */
export function scoreForReview(result: ReadAloudResult, kind: ReviewKind, sound: string): number | undefined {
  const scores = occurrences(result, kind, sound).map(entry => entry.score);
  return scores.length ? Math.min(...scores) : undefined;
}

/** Whether any occurrence of the reviewed sound was heard as a different one, whatever its score. */
export function heardWrong(result: ReadAloudResult, kind: ReviewKind, sound: string): boolean {
  return occurrences(result, kind, sound).some(entry => entry.wrong);
}
