import type { CoachLocale, WordAssessment } from "./judge-types.ts";
import { mandarinSegments, type PassageSegmenter } from "./passage-coverage.ts";
import { lookupWord, type Vocabulary } from "./vocab-lookup.ts";

export const EXPECTED_TARGET = "Expected a target word.";

/** NFC, lower case, punctuation, symbols and whitespace removed. */
export function normalizeSpoken(value: string): string {
  return value.normalize("NFC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}

export type UnderstoodInput = {
  locale: CoachLocale;
  recognised: string;
  words: WordAssessment[];
  targetWord: string;
  vocabulary: Vocabulary;
  segmenter?: PassageSegmenter;
};

/** The target as normalised; a target with nothing left (blank, "。") is rejected. */
export function readTarget(value: unknown): string {
  const target = typeof value === "string" ? normalizeSpoken(value) : "";
  if (!target) throw new Error(EXPECTED_TARGET);
  return target;
}

/** The Azure word whose own text holds the matched unit (和朋友 for 朋友); null when none does. */
function containing(words: WordAssessment[], unit: string): WordAssessment | null {
  return words.find(word => normalizeSpoken(word.word).includes(unit)) ?? null;
}

/** Headword through the English word data; a word without an entry stands for itself. */
function englishHeadword(vocabulary: Vocabulary, word: string): string {
  const entry = lookupWord(vocabulary, "en-US", word);
  return entry.status === "found" ? entry.headword : word;
}

function matchedEnglishUnit(input: UnderstoodInput, target: string): string | undefined {
  const wanted = englishHeadword(input.vocabulary, target);
  return input.recognised.split(/\s+/).map(normalizeSpoken).find(word => word && englishHeadword(input.vocabulary, word) === wanted);
}

function matchedChineseUnit(input: UnderstoodInput, target: string): string | undefined {
  const segments = (input.segmenter ?? mandarinSegments)(input.recognised);
  return segments.map(normalizeSpoken).find(token => token === target);
}

/**
 * Whether the sentence held the target, and the Azure scores of the unit that matched. Matching is on whole
 * tokens (zh-CN, segmented) or headwords (en-US), never a bare substring; a match no Azure word contains
 * counts as understood with no unit scores.
 */
export function findTargetWord(input: UnderstoodInput): { understood: boolean; word: WordAssessment | null } {
  const target = normalizeSpoken(input.targetWord);
  const unit = input.locale === "zh-CN" ? matchedChineseUnit(input, target) : matchedEnglishUnit(input, target);
  if (unit === undefined) return { understood: false, word: null };
  return { understood: true, word: containing(input.words, unit) };
}
