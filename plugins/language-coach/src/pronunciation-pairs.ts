import { dictionary } from "cmu-pronouncing-dictionary";
import { pinyin } from "pinyin-pro";
import type { CoachLocale } from "./judge-types.ts";
import { MANDARIN_PAIR_LEXICON } from "./pronunciation-pairs-lexicon.ts";
import { ARPABET_TO_IPA } from "./pronunciation-pair-ipa.ts";

export type LessonWord = { text: string; hint: string };
export type LessonPair = { a: LessonWord; b: LessonWord };

export type EnglishContrast =
  | "th-s"
  | "dh-d"
  | "l-r"
  | "v-w"
  | "vowel-length"
  | "final-t-d";

export type MandarinContrast =
  | "tone-1-2"
  | "tone-2-3"
  | "tone-3-4"
  | "tone-4-neutral";

export type PronunciationContrast = EnglishContrast | MandarinContrast;

const EN_CONTRASTS = new Set<EnglishContrast>(["th-s", "dh-d", "l-r", "v-w", "vowel-length", "final-t-d"]);
const ZH_CONTRASTS = new Set<MandarinContrast>(["tone-1-2", "tone-2-3", "tone-3-4", "tone-4-neutral"]);

export const ENGLISH_CONTRAST_ALIASES: Record<EnglishContrast, { phonemeA: string; phonemeB: string; position?: "final" }> = {
  "th-s": { phonemeA: "TH", phonemeB: "S" },
  "dh-d": { phonemeA: "DH", phonemeB: "D" },
  "l-r": { phonemeA: "L", phonemeB: "R" },
  "v-w": { phonemeA: "V", phonemeB: "W" },
  "vowel-length": { phonemeA: "IH", phonemeB: "IY" },
  "final-t-d": { phonemeA: "T", phonemeB: "D", position: "final" },
};

const MANDARIN_TONE_CONTRASTS: Record<MandarinContrast, [number, number]> = {
  "tone-1-2": [1, 2],
  "tone-2-3": [2, 3],
  "tone-3-4": [3, 4],
  "tone-4-neutral": [4, 0],
};

const MAX_SHOW = 8;
const MIN_PREFERRED = 4;

function stripStress(phone: string): string {
  return phone.replace(/[0-9]/, "");
}

function dictionaryPhones(word: string): string[] | undefined {
  const key = word.toLowerCase();
  if (Object.hasOwn(dictionary, key)) return dictionary[key]!.split(" ").map(stripStress);
  const alt = `${key}(2)`;
  return Object.hasOwn(dictionary, alt) ? dictionary[alt]!.split(" ").map(stripStress) : undefined;
}

function pairKey(left: string, right: string): string {
  return left < right ? `${left}\0${right}` : `${right}\0${left}`;
}

const PREFERRED_EN_WORDS = new Set(["light", "right", "lock", "rock", "lace", "race", "play", "pray", "leaf", "reef"]);

function scoreWord(word: string): number {
  if (!/^[a-z]+$/.test(word)) return 1000;
  if (PREFERRED_EN_WORDS.has(word)) return 0;
  return word.length;
}

function rankPairs(pairs: LessonPair[]): LessonPair[] {
  return [...pairs].sort((left, right) => scoreWord(left.a.text) + scoreWord(left.b.text) - (scoreWord(right.a.text) + scoreWord(right.b.text)));
}

function englishPhonemePairs(phonemeA: string, phonemeB: string, position?: "final"): LessonPair[] {
  const buckets = new Map<string, { word: string; position: number; phones: string[] }[]>();
  for (const key of Object.keys(dictionary)) {
    if (key.includes("(")) continue;
    const phones = dictionaryPhones(key);
    if (!phones) continue;
    for (let index = 0; index < phones.length; index++) {
      if (position === "final" && index !== phones.length - 1) continue;
      const phone = phones[index]!;
      if (phone !== phonemeA && phone !== phonemeB) continue;
      const signature = phones.map((entry, place) => (place === index ? "#" : entry)).join(" ");
      const bucketKey = `${signature}@${phones.length}`;
      if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
      buckets.get(bucketKey)!.push({ word: key, position: index, phones });
    }
  }

  const seen = new Set<string>();
  const pairs: LessonPair[] = [];
  for (const items of buckets.values()) {
    for (let left = 0; left < items.length; left++) {
      for (let right = left + 1; right < items.length; right++) {
        const a = items[left]!;
        const b = items[right]!;
        if (a.position !== b.position) continue;
        const phonesA = a.phones;
        const phonesB = b.phones;
        let differences = 0;
        let at = -1;
        for (let index = 0; index < phonesA.length; index++) {
          if (phonesA[index] !== phonesB[index]) {
            differences++;
            at = index;
          }
        }
        if (differences !== 1 || at !== a.position) continue;
        const phoneA = phonesA[at]!;
        const phoneB = phonesB[at]!;
        if (!((phoneA === phonemeA && phoneB === phonemeB) || (phoneA === phonemeB && phoneB === phonemeA))) continue;
        const key = pairKey(a.word, b.word);
        if (seen.has(key)) continue;
        seen.add(key);
        const first = phoneA === phonemeA ? a : b;
        const second = first === a ? b : a;
        pairs.push({ a: { text: first.word, hint: "" }, b: { text: second.word, hint: "" } });
      }
    }
  }
  return rankPairs(pairs);
}

export function toneSyllablePairs(lexicon: string, toneA: number, toneB: number): LessonPair[] {
  const byBase = new Map<string, { text: string; tone: number; pinyin: string }[]>();
  for (const character of [...new Set(lexicon)]) {
    const numeric = pinyin(character, { toneType: "num", type: "array", toneSandhi: false })[0];
    if (!numeric) continue;
    const match = /^([a-züv]+)([0-5])$/.exec(numeric);
    if (!match?.[1] || !match[2]) continue;
    const tone = Number(match[2]) % 5; // pinyin-pro numbers the neutral tone 5; contrasts use 0
    const base = match[1];
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base)!.push({
      text: character,
      tone,
      pinyin: pinyin(character, { toneType: "symbol", toneSandhi: false }),
    });
  }

  const pairs: LessonPair[] = [];
  const seen = new Set<string>();
  for (const items of byBase.values()) {
    const leftItems = items.filter(item => item.tone === toneA);
    const rightItems = items.filter(item => item.tone === toneB);
    for (const left of leftItems) {
      for (const right of rightItems) {
        const key = pairKey(left.text, right.text);
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push({
          a: { text: left.text, hint: left.pinyin },
          b: { text: right.text, hint: right.pinyin },
        });
      }
    }
  }
  return pairs;
}

export function isPronunciationContrast(language: CoachLocale, contrast: string): contrast is PronunciationContrast {
  if (language === "en-US") return EN_CONTRASTS.has(contrast as EnglishContrast);
  return ZH_CONTRASTS.has(contrast as MandarinContrast);
}

export function contrastLabel(language: CoachLocale, contrast: PronunciationContrast): string {
  if (language === "en-US") {
    const { phonemeA, phonemeB, position } = ENGLISH_CONTRAST_ALIASES[contrast as EnglishContrast];
    const ipaA = ARPABET_TO_IPA[phonemeA] ?? phonemeA;
    const ipaB = ARPABET_TO_IPA[phonemeB] ?? phonemeB;
    const place = position === "final" ? " at the end of the word" : "";
    return `/${ipaA}/ versus /${ipaB}/${place}`;
  }
  const [toneA, toneB] = MANDARIN_TONE_CONTRASTS[contrast as MandarinContrast];
  const toneName = (tone: number) => (tone === 0 ? "neutral tone" : `tone ${tone}`);
  return `${toneName(toneA)} versus ${toneName(toneB)}`;
}

export type GeneratedLessonPairs = {
  pairs: LessonPair[];
  found: number;
  preferred: number;
  shortfall: boolean;
};

export function generateLessonPairs(
  language: CoachLocale,
  contrast: PronunciationContrast,
  options: { lexicon?: string } = {},
): GeneratedLessonPairs {
  const pairs = language === "en-US"
    ? (() => {
        const alias = ENGLISH_CONTRAST_ALIASES[contrast as EnglishContrast];
        return englishPhonemePairs(alias.phonemeA, alias.phonemeB, alias.position);
      })()
    : (() => {
        const [toneA, toneB] = MANDARIN_TONE_CONTRASTS[contrast as MandarinContrast];
        return toneSyllablePairs(options.lexicon ?? MANDARIN_PAIR_LEXICON, toneA, toneB);
      })();

  const found = pairs.length;
  const limited = rankPairs(pairs).slice(0, MAX_SHOW);
  return {
    pairs: limited,
    found,
    preferred: MIN_PREFERRED,
    shortfall: found < MIN_PREFERRED,
  };
}

export function lessonPairCountMessage(result: GeneratedLessonPairs): string | undefined {
  if (!result.shortfall) return undefined;
  const noun = result.found === 1 ? "pair" : "pairs";
  return `Only ${result.found} dictionary ${noun} matched this target; showing them without inventing more.`;
}