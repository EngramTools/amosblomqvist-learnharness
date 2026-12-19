import type { CoachLocale } from "./judge-types.ts";
import { PLACEMENT_BANDS, PLACEMENT_DISTRACTOR_COUNT, PLACEMENT_ITEM_COUNT } from "./placement-contract.ts";
import type { LanguageVocabulary } from "./vocab-lookup.ts";

/** 8 items plus 3 distractors: the fewest candidates a placeable band can carry. */
export const PLACEMENT_MIN_CANDIDATES = PLACEMENT_ITEM_COUNT + PLACEMENT_DISTRACTOR_COUNT;

export type PlacementItem = {
  /** The word whose meaning the learner chooses. */
  headword: string;
  /** The word list's pinyin reading for zh-CN; always empty for en-US. */
  hint: string;
  /** Four glosses: the headword's first gloss among three same-band distractors. */
  options: string[];
  /** The index of the headword's first gloss in `options`. */
  correct: number;
};

/** One band's word: its headword, its hint and every gloss of every sense. */
type Candidate = { headword: string; hint: string; glosses: string[] };

/** mulberry32: a 32-bit state drives the whole placement determinism, so the seed is the only input. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates over a copy, consuming the caller's generator so the seed fixes every draw. */
function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    const held = copy[index]!;
    copy[index] = copy[swap]!;
    copy[swap] = held;
  }
  return copy;
}

/** Code-point order, not UTF-16 code-unit order: the contract's sort for the band's headwords. */
function compareCodePoints(left: string, right: string): number {
  let offset = 0;
  while (offset < left.length && offset < right.length) {
    const leftPoint = left.codePointAt(offset)!;
    const rightPoint = right.codePointAt(offset)!;
    if (leftPoint !== rightPoint) return leftPoint - rightPoint;
    offset += leftPoint > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

/** The band's glossed headwords sorted by code point after NFC, keeping only the first candidate of each first gloss. */
export function placementCandidates(words: LanguageVocabulary, language: CoachLocale, band: number): Candidate[] {
  if (words.status !== "ready" || band < 1 || band > PLACEMENT_BANDS[language]) return [];
  const sorted = [...words.words]
    .filter(([, data]) => data.band === band)
    .map(([headword]) => headword.normalize("NFC"))
    .sort(compareCodePoints);
  const claimed = new Set<string>();
  const candidates: Candidate[] = [];
  for (const headword of sorted) {
    const glosses = words.glosses[headword] ?? [];
    const first = glosses[0];
    if (first === undefined || claimed.has(first)) continue;
    claimed.add(first);
    candidates.push({ headword, hint: language === "zh-CN" ? words.words.get(headword)?.pronunciation ?? "" : "", glosses });
  }
  return candidates;
}

/** One item: the correct gloss plus three distractor glosses that are no sense of this headword, shuffled into place. */
function itemFor(candidate: Candidate, rest: readonly Candidate[], random: () => number): PlacementItem {
  const senses = new Set(candidate.glosses);
  const distractors = rest
    .map(peer => peer.glosses[0]!)
    .filter(gloss => !senses.has(gloss))
    .slice(0, PLACEMENT_DISTRACTOR_COUNT);
  const options = shuffled([candidate.glosses[0]!, ...distractors], random);
  return { headword: candidate.headword, hint: candidate.hint, options, correct: options.indexOf(candidate.glosses[0]!) };
}

/**
 * The band's 8 items under one seed: a Fisher-Yates shuffle of the candidates fixes the items, each item's
 * distractors come from the remaining candidates in that shuffled order, and the 4 options are shuffled with
 * the same generator. `gradeAnswer` and `validateAnswer` regenerate the items through exactly this function.
 */
export function placementItems(words: LanguageVocabulary, language: CoachLocale, band: number, seed: number): PlacementItem[] {
  const random = mulberry32(seed);
  const candidates = shuffled(placementCandidates(words, language, band), random);
  return candidates.slice(0, PLACEMENT_ITEM_COUNT).map(candidate => itemFor(candidate, candidates.slice(PLACEMENT_ITEM_COUNT), random));
}
