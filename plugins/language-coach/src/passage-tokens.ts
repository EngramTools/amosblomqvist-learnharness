import { pinyin } from "pinyin-pro";
import type { CoachLocale } from "./judge-types.ts";
import { mandarinSegments, type PassageSegmenter } from "./passage-coverage.ts";
import type { WordLookup } from "./vocab-lookup.ts";

/** One passage-reader token; joining every token's text reproduces the input text exactly. */
export type PassageReaderToken = {
  text: string;
  wordLike: boolean;
  pinyin?: string;
  headword?: string;
  planned: boolean;
};

/** Resolves a surface form to its list entry, if the word list has one. */
export type PassageLookup = (surface: string) => WordLookup;

const EN_WORD = /\p{L}+(?:[-'’]\p{L}+)*|\d+/gu;
const HAN_SEGMENT = /^\p{Script=Han}+$/u;
/** The HSK list's longest headword is 4 characters (不好意思); merging stops well past it so a long run stays cheap. */
const MAX_MERGED_WORD_LENGTH = 8;

const isHanCharacter = (character: string) => /\p{Script=Han}/u.test(character);
const isLetterCharacter = (character: string) => /\p{L}/u.test(character);
const isDigitCharacter = (character: string) => /[0-9]/.test(character);

function plainToken(text: string): PassageReaderToken {
  return { text, wordLike: false, planned: false };
}

/** The planned headwords: an inflected planned surface resolves to its headword first. */
function plannedHeadwords(plannedWords: string[], lookup: PassageLookup): Set<string> {
  const headwords = new Set<string>();
  for (const surface of plannedWords) {
    const entry = lookup(surface);
    if (entry.status === "found") headwords.add(entry.headword);
  }
  return headwords;
}

/** The list entry for `surface`, when the word list holds it. */
function listEntry(surface: string, lookup: PassageLookup): WordLookup | undefined {
  const entry = lookup(surface);
  return entry.status === "found" ? entry : undefined;
}

/** A word token: the list entry supplies the headword (and zh-CN dictionary pinyin); anything else is an unknown word. */
function wordToken(locale: CoachLocale, surface: string, entry: WordLookup, planned: ReadonlySet<string>): PassageReaderToken {
  if (entry.status !== "found") return { text: surface, wordLike: true, planned: false };
  const token: PassageReaderToken = { text: surface, wordLike: true, headword: entry.headword, planned: planned.has(entry.headword) };
  if (locale === "zh-CN") token.pinyin = entry.pronunciation;
  return token;
}

/** A single Han character the list does not hold: pinyin-pro supplies its reading. */
function characterToken(character: string, reading: string): PassageReaderToken {
  return { text: character, wordLike: true, pinyin: reading, planned: false };
}

/** en-US: letter words (apostrophes and hyphens stay inside) are word tokens; digit runs and the gaps are plain text. */
function tokenizeEnglish(text: string, lookup: PassageLookup, planned: ReadonlySet<string>): PassageReaderToken[] {
  const tokens: PassageReaderToken[] = [];
  let index = 0;
  for (const match of text.matchAll(EN_WORD)) {
    if (match.index > index) tokens.push(plainToken(text.slice(index, match.index)));
    const surface = match[0];
    tokens.push(/\d/.test(surface) ? plainToken(surface) : wordToken("en-US", surface, lookup(surface), planned));
    index = match.index + surface.length;
  }
  if (index < text.length) tokens.push(plainToken(text.slice(index)));
  return tokens;
}

/** Greedy longest match across adjacent Han segments: the longest list word made of whole segments from `start`,
 *  so a known word the segmenter split (分|钟) is one token, as in the coverage checker. */
function longestMergedWord(segments: string[], start: number, lookup: PassageLookup): { surface: string; entry: WordLookup; next: number } | undefined {
  if (!HAN_SEGMENT.test(segments[start]!)) return undefined;
  let best: { surface: string; entry: WordLookup; next: number } | undefined;
  let surface = "";
  for (let end = start; end < segments.length && HAN_SEGMENT.test(segments[end]!); end++) {
    surface += segments[end];
    if (surface.length > MAX_MERGED_WORD_LENGTH) break;
    const entry = listEntry(surface, lookup);
    if (entry) best = { surface, entry, next: end + 1 };
  }
  return best;
}

/** The longest list word starting at `index` inside one segment, or undefined. */
function longestPrefixWord(segment: string, index: number, lookup: PassageLookup): { surface: string; entry: WordLookup } | undefined {
  for (let end = segment.length; end > index; end--) {
    const surface = segment.slice(index, end);
    const entry = listEntry(surface, lookup);
    if (entry) return { surface, entry };
  }
  return undefined;
}

/** A Han segment the list does not hold is re-split: the longest list-word prefix, then one token per leftover character. */
function reSplitHanSegment(segment: string, lookup: PassageLookup, planned: ReadonlySet<string>): PassageReaderToken[] {
  const tokens: PassageReaderToken[] = [];
  const readings = pinyin(segment, { type: "array" });
  let index = 0;
  while (index < segment.length) {
    const word = longestPrefixWord(segment, index, lookup);
    if (word) {
      tokens.push(wordToken("zh-CN", word.surface, word.entry, planned));
      index += word.surface.length;
    } else {
      tokens.push(characterToken(segment.charAt(index), readings[index]!));
      index += 1;
    }
  }
  return tokens;
}

type NonHanKind = "letter" | "digit" | "other";

const nonHanKindOf = (character: string): NonHanKind =>
  isLetterCharacter(character) ? "letter" : isDigitCharacter(character) ? "digit" : "other";

/** A non-Han segment (pinyin-pro groups them with `nonZh: "consecutive"`): Unicode letter runs are word-like
 *  tokens with no list lookup (café), digit runs and the rest are plain text. */
function splitNonHanSegment(segment: string): PassageReaderToken[] {
  const tokens: PassageReaderToken[] = [];
  let index = 0;
  while (index < segment.length) {
    const kind = nonHanKindOf(segment.charAt(index));
    let end = index + 1;
    while (end < segment.length && nonHanKindOf(segment.charAt(end)) === kind) end += 1;
    const run = segment.slice(index, end);
    tokens.push(kind === "letter" ? { text: run, wordLike: true, planned: false } : plainToken(run));
    index = end;
  }
  return tokens;
}

/** zh-CN tokens: the longest list word over adjacent segments, else the segment re-split; punctuation and spaces are plain text. */
function tokenizeMandarin(text: string, lookup: PassageLookup, planned: ReadonlySet<string>, segmenter: PassageSegmenter): PassageReaderToken[] {
  const segments = segmenter(text);
  const tokens: PassageReaderToken[] = [];
  for (let index = 0; index < segments.length;) {
    const segment = segments[index]!;
    if (!HAN_SEGMENT.test(segment)) {
      tokens.push(...splitNonHanSegment(segment));
      index += 1;
      continue;
    }
    const merged = longestMergedWord(segments, index, lookup);
    if (merged) {
      tokens.push(wordToken("zh-CN", merged.surface, merged.entry, planned));
      index = merged.next;
    } else {
      tokens.push(...reSplitHanSegment(segment, lookup, planned));
      index += 1;
    }
  }
  return tokens;
}

/** Every token of `text` in order, sharing the coverage checker's tokeniser: pinyin-pro with the modern
 *  dictionary and the greedy re-split for zh-CN, the word regex for en-US. */
export function tokenizePassageText(
  locale: CoachLocale,
  text: string,
  lookup: PassageLookup,
  plannedWords: string[],
  segmenter: PassageSegmenter = mandarinSegments,
): PassageReaderToken[] {
  const planned = plannedHeadwords(plannedWords, lookup);
  return locale === "en-US" ? tokenizeEnglish(text, lookup, planned) : tokenizeMandarin(text, lookup, planned, segmenter);
}
