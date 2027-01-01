import { dictionary } from "cmu-pronouncing-dictionary";
import { pinyin } from "pinyin-pro";
import type { CoachLocale } from "./judge-types.ts";
import { MANDARIN_PAIR_LEXICON, MANDARIN_WORD_PAIRS } from "./pronunciation-pairs-lexicon.ts";
import { COMMON_ENGLISH_WORDS } from "./pronunciation-pair-words.ts";
import {
  ENGLISH_CONTRAST_ALIASES,
  MANDARIN_TONE_CONTRASTS,
  type EnglishContrast,
  type GeneratedLessonPairs,
  type LessonPair,
  type MandarinContrast,
  type PronunciationContrast,
} from "./pronunciation-contrasts.ts";

const MAX_SHOW = 8;
const MIN_PREFERRED = 4;

const baseOf = (phone: string): string => phone.replace(/[0-9]/, "");

/** Stress-marked CMUdict phones, so a pair that also changes the vowel's stress is not a minimal pair. */
function dictionaryPhones(word: string): string[] | undefined {
  const entry = Object.hasOwn(dictionary, word) ? dictionary[word] : undefined;
  return entry?.split(" ");
}

/**
 * Real minimal pairs for one phoneme contrast among the common words for it: both words
 * differ at exactly one phone (the contrast), stress kept, and each distinct sound pair
 * appears once (right/write count as one, keeping the earlier word), in word-list order.
 */
export function englishPhonemePairs(contrast: EnglishContrast): LessonPair[] {
  const { phonemeA, phonemeB, position } = ENGLISH_CONTRAST_ALIASES[contrast];
  const words = COMMON_ENGLISH_WORDS[contrast].flatMap((word, rank) => {
    const phones = dictionaryPhones(word);
    return phones ? [{ word, rank, phones }] : [];
  });

  const ranked = new Map<string, { score: number; pair: LessonPair }>();
  for (let left = 0; left < words.length; left++) {
    for (let right = left + 1; right < words.length; right++) {
      const x = words[left]!;
      const y = words[right]!;
      if (x.phones.length !== y.phones.length) continue;
      const at = x.phones.findIndex((phone, index) => phone !== y.phones[index]);
      if (at < 0) continue;
      if (x.phones.some((phone, index) => index !== at && phone !== y.phones[index])) continue;
      if (position === "final" && at !== x.phones.length - 1) continue;
      const soundX = x.phones[at]!;
      const soundY = y.phones[at]!;
      const forward = baseOf(soundX) === phonemeA && baseOf(soundY) === phonemeB;
      const backward = baseOf(soundX) === phonemeB && baseOf(soundY) === phonemeA;
      if (!forward && !backward) continue;
      const [first, second] = forward ? [x, y] : [y, x];
      const key = `${first.phones.join(" ")}\0${second.phones.join(" ")}`;
      const score = first.rank + second.rank;
      const kept = ranked.get(key);
      if (kept && kept.score <= score) continue;
      ranked.set(key, { score, pair: { a: { text: first.word, hint: "" }, b: { text: second.word, hint: "" } } });
    }
  }
  return [...ranked.values()].map(entry => entry.pair);
}

/** One pair per pinyin syllable, so a card never repeats the same sounds with other characters. */
export function toneSyllablePairs(lexicon: string, toneA: number, toneB: number): LessonPair[] {
  const byBase = new Map<string, { a?: LessonPair["a"]; b?: LessonPair["b"] }>();
  for (const character of new Set(lexicon)) {
    const numeric = pinyin(character, { toneType: "num", type: "array", toneSandhi: false })[0];
    const match = numeric ? /^([a-züv]+)([0-5])$/.exec(numeric) : null;
    if (!match?.[1] || !match[2]) continue;
    const tone = Number(match[2]) % 5; // pinyin-pro numbers the neutral tone 5; contrasts use 0
    if (tone !== toneA && tone !== toneB) continue;
    const word = { text: character, hint: pinyin(character, { toneType: "symbol", toneSandhi: false }) };
    const slot = byBase.get(match[1]) ?? {};
    byBase.set(match[1], slot);
    if (tone === toneA) slot.a ??= word;
    else slot.b ??= word;
  }
  return [...byBase.values()].flatMap(slot => (slot.a && slot.b ? [{ a: slot.a, b: slot.b }] : []));
}

export function generateLessonPairs(
  language: CoachLocale,
  contrast: PronunciationContrast,
  options: { lexicon?: string } = {},
): GeneratedLessonPairs {
  let pairs: LessonPair[];
  if (language === "en-US") {
    pairs = englishPhonemePairs(contrast as EnglishContrast);
  } else {
    const [toneA, toneB] = MANDARIN_TONE_CONTRASTS[contrast as MandarinContrast];
    // A lexicon override replaces all the Mandarin data, so the curated words stay out of it.
    const words = options.lexicon === undefined ? (MANDARIN_WORD_PAIRS[contrast as MandarinContrast] ?? []) : [];
    pairs = [...toneSyllablePairs(options.lexicon ?? MANDARIN_PAIR_LEXICON, toneA, toneB), ...words];
  }
  return {
    pairs: pairs.slice(0, MAX_SHOW),
    found: pairs.length,
    preferred: MIN_PREFERRED,
    shortfall: pairs.length < MIN_PREFERRED,
  };
}
