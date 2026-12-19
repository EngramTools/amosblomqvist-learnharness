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

/** The band's glossed headwords sorted by code point after NFC, keeping only the first candidate of each first gloss.
 *  Keep-first: of a pair sharing a first gloss, the earlier headword is served and the later one is excluded, so a
 *  band of 12 words with one duplicate pair still holds 11 candidates. */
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

/** The glosses the band offers as distractors: every sense of every other word of the band, minus this word's own senses. */
function distractorPool(candidate: Candidate, peers: readonly Candidate[]): string[] {
  const senses = new Set(candidate.glosses);
  const pool = new Set<string>();
  for (const peer of peers) {
    if (peer.headword === candidate.headword) continue;
    for (const gloss of peer.glosses) {
      if (senses.has(gloss)) continue;
      pool.add(gloss);
    }
  }
  return [...pool];
}

/**
 * One item: the correct gloss plus three distractor glosses that are no sense of this headword, shuffled into place.
 * The pool is the whole band's glosses, so three distractors are always there; the rotation moves the start along
 * the pool, so the items of a band never share one set of distractors and no option stands out across the band.
 */
function itemFor(candidate: Candidate, peers: readonly Candidate[], rotation: number, random: () => number): PlacementItem | undefined {
  const pool = distractorPool(candidate, peers);
  if (pool.length < PLACEMENT_DISTRACTOR_COUNT) return undefined;
  const start = rotation % pool.length;
  const rotated = [...pool.slice(start), ...pool.slice(0, start)];
  const distractors = rotated.slice(0, PLACEMENT_DISTRACTOR_COUNT);
  const options = shuffled([candidate.glosses[0]!, ...distractors], random);
  return { headword: candidate.headword, hint: candidate.hint, options, correct: options.indexOf(candidate.glosses[0]!) };
}

/** How many of the band's words can each serve as an item: a word needs three eligible distractors of its own. */
export function placementServableCount(words: LanguageVocabulary, language: CoachLocale, band: number): number {
  const candidates = placementCandidates(words, language, band);
  const pool = new Set(candidates.flatMap(candidate => candidate.glosses));
  return candidates.filter(candidate => {
    const senses = new Set(candidate.glosses);
    let eligible = 0;
    for (const gloss of pool) {
      if (!senses.has(gloss) && ++eligible === PLACEMENT_DISTRACTOR_COUNT) return true;
    }
    return false;
  }).length;
}

/**
 * The band's 8 items under one seed: a Fisher-Yates shuffle of the candidates fixes the items, each item's
 * distractors come from the whole band's glosses, and the 4 options are shuffled with the same generator.
 * `gradeAnswer` and `validateAnswer` regenerate the items through exactly this function.
 */
export function placementItems(words: LanguageVocabulary, language: CoachLocale, band: number, seed: number): PlacementItem[] {
  const random = mulberry32(seed);
  const candidates = shuffled(placementCandidates(words, language, band), random);
  const items: PlacementItem[] = [];
  for (const candidate of candidates) {
    if (items.length === PLACEMENT_ITEM_COUNT) break;
    const item = itemFor(candidate, candidates, items.length * PLACEMENT_DISTRACTOR_COUNT, random);
    if (item) items.push(item);
  }
  return items;
}
