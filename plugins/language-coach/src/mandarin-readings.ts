import { pinyin } from "pinyin-pro";
import { mandarinSegments } from "./passage-coverage.ts";
import type { LanguageVocabulary } from "./vocab-lookup.ts";

/** pinyin-pro reads character by character without a word dictionary (朋友 "péng yǒu"), so the word list corrects it. */
type Words = Extract<LanguageVocabulary, { status: "ready" }>["words"];

/** One Han character; every one of them is a letter, so drill tokens keep them all when punctuation is stripped. */
export const HAN_CHARACTER = /\p{Unified_Ideograph}/u;
const HAN_RUN = /\p{Unified_Ideograph}+/gu;
/** Drills say 一 and 不 in their base tone, while the word list writes the sandhi. */
const BASE_TONES: Record<string, string> = { 一: "yī", 不: "bù" };
/** Acute, grave, macron and caron; the diaeresis of ü is part of the letter and stays. */
const TONE_MARKS = /[\u0300\u0301\u0304\u030c]/g;
const MAX_CACHED_TEXTS = 256;

/** One entry per Han character of a text, in order; `undefined` keeps pinyin-pro's reading. */
export type Readings = readonly (string | undefined)[];

let words: Words | undefined;
/** Segmentation costs about 35-40 ms, so each distinct text pays it once. */
const cache = new Map<string, Readings>();

/** Set once per activation; an empty or unreadable word list leaves pinyin-pro's readings alone. */
export function setMandarinReadings(vocabulary: LanguageVocabulary): void {
  words = vocabulary.status === "ready" ? vocabulary.words : undefined;
  cache.clear();
}

/** The letter groups `character` may take at this place; "r" is the erhua 儿, written into its neighbour's syllable. */
function spellings(character: string, index: number): string[] {
  const readings = pinyin(character, { type: "array", toneType: "none", multiple: true });
  return character === "儿" && index > 0 ? [...readings, "r"] : readings;
}

/** Cuts the dictionary's letters into one syllable per character, or nothing when they cannot be matched up. */
function split(characters: string[], letters: string, bare: string, index = 0, start = 0): string[] | undefined {
  const character = characters[index];
  if (character === undefined) return start === letters.length ? [] : undefined;
  for (const spelling of spellings(character, index)) {
    if (!bare.startsWith(spelling, start)) continue;
    const end = start + spelling.length;
    const rest = split(characters, letters, bare, index + 1, end);
    if (rest) return [letters.slice(start, end), ...rest];
  }
  return undefined;
}

function alignReading(characters: string[], pronunciation: string): Readings | undefined {
  const letters = pronunciation.normalize("NFC").toLowerCase().replace(/[\s'’-]/g, "");
  const toneless = letters.normalize("NFD").replace(TONE_MARKS, "").normalize("NFC");
  return split(characters, letters, toneless)?.map((syllable, index) => {
    const character = characters[index]!;
    // The erhua 儿 has no syllable of its own, so its entry stays as it was.
    if (character === "儿" && syllable === "r") return undefined;
    return BASE_TONES[character] ?? syllable;
  });
}

/** The longest listed word of two or more characters that starts at `start` and can be aligned. */
function wordAt(characters: string[], start: number): Readings | undefined {
  for (let end = characters.length; end > start + 1; end--) {
    const slice = characters.slice(start, end);
    const entry = words?.get(slice.join(""));
    const readings = entry && alignReading(slice, entry.pronunciation);
    if (readings) return readings;
  }
  return undefined;
}

/** The segmenter may return a compound the list lacks (好朋友), so each segment is matched again inside. */
function segmentReadings(segment: string): Readings {
  const characters = Array.from(segment);
  const readings: (string | undefined)[] = [];
  while (readings.length < characters.length) {
    readings.push(...wordAt(characters, readings.length) ?? [undefined]);
  }
  return readings;
}

/** The word list's readings for `text`; empty when there is no list or no two Han characters meet. */
export function mandarinReadings(text: string): Readings {
  if (!words || !(text.match(HAN_RUN) ?? []).some(run => run.length > 1)) return [];
  let readings = cache.get(text);
  if (!readings) {
    readings = mandarinSegments(text).flatMap(segment => (segment.match(HAN_RUN) ?? []).flatMap(segmentReadings));
    if (cache.size >= MAX_CACHED_TEXTS) cache.delete(cache.keys().next().value!);
    cache.set(text, readings);
  }
  return readings;
}
