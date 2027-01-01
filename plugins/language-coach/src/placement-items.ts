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

/** The band's glossed headwords sorted by code point after NFC. Headwords that share a first gloss are all
 *  dropped: that gloss would be a right answer for more than one of them. */
export function placementCandidates(words: LanguageVocabulary, language: CoachLocale, band: number): Candidate[] {
  if (words.status !== "ready" || band < 1 || band > PLACEMENT_BANDS[language]) return [];
  const sorted = [...words.words]
    .filter(([, data]) => data.band === band)
    .map(([headword]) => headword.normalize("NFC"))
    .sort(compareCodePoints);
  const glossed: Candidate[] = [];
  const uses = new Map<string, number>();
  for (const headword of sorted) {
    const glosses = words.glosses[headword] ?? [];
    const first = glosses[0];
    if (first === undefined) continue;
    uses.set(first, (uses.get(first) ?? 0) + 1);
    glossed.push({ headword, hint: language === "zh-CN" ? words.words.get(headword)?.pronunciation ?? "" : "", glosses });
  }
  return glossed.filter(candidate => uses.get(candidate.glosses[0]!) === 1);
}

/**
 * The band's items under one seed. A Fisher-Yates shuffle of the candidates fixes the order and the first 8 are the
 * items. Distractors are first glosses of the remaining candidates, read through one cursor that continues from item
 * to item and wraps; a gloss that is any sense of the item's headword is skipped. When one full pass gives fewer than
 * 3, the rest are first glosses of the other items, in item order. The 4 options are then shuffled with the same
 * generator. `gradeAnswer` and `validateAnswer` regenerate the items through exactly this function.
 */
export function placementItems(words: LanguageVocabulary, language: CoachLocale, band: number, seed: number): PlacementItem[] {
  const random = mulberry32(seed);
  const candidates = shuffled(placementCandidates(words, language, band), random);
  const chosen = candidates.slice(0, PLACEMENT_ITEM_COUNT);
  const spare = candidates.slice(PLACEMENT_ITEM_COUNT);
  let cursor = 0;
  return chosen.map(({ headword, hint, glosses }) => {
    const senses = new Set(glosses);
    const distractors: string[] = [];
    for (let read = 0; read < spare.length && distractors.length < PLACEMENT_DISTRACTOR_COUNT; read++) {
      const gloss = spare[cursor]!.glosses[0]!;
      cursor = (cursor + 1) % spare.length;
      if (!senses.has(gloss)) distractors.push(gloss);
    }
    // The headword's own first gloss is one of its senses, so this never reads the item itself.
    for (let index = 0; index < chosen.length && distractors.length < PLACEMENT_DISTRACTOR_COUNT; index++) {
      const gloss = chosen[index]!.glosses[0]!;
      if (!senses.has(gloss)) distractors.push(gloss);
    }
    const options = shuffled([glosses[0]!, ...distractors], random);
    return { headword, hint, options, correct: options.indexOf(glosses[0]!) };
  });
}
