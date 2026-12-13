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


function plainToken(text: string): PassageReaderToken {
  return { text, wordLike: false, planned: false };
}

/** A word-like token with no list entry: no headword, never planned. */
function unknownWordToken(text: string): PassageReaderToken {
  return { text, wordLike: true, planned: false };
}

type FoundWord = Extract<WordLookup, { status: "found" }>;
/** A surface the word list holds, with its entry. */
type ListWord = { surface: string; entry: FoundWord };

/** What every token builder shares: the word list, the planned headwords, and whether list words carry their dictionary pinyin. */
type TokenContext = { lookup: PassageLookup; planned: ReadonlySet<string>; pinyin: boolean };

/** One `tokenize-passage` request; the segmenter defaults to the coverage checker's. */
export type PassageTokenRequest = {
  locale: CoachLocale;
  text: string;
  lookup: PassageLookup;
  plannedWords: string[];
  segmenter?: PassageSegmenter;
};

/** The list entry for `surface`, when the word list holds it. */
function listEntry(surface: string, lookup: PassageLookup): FoundWord | undefined {
  const entry = lookup(surface);
  return entry.status === "found" ? entry : undefined;
}

/** The planned headwords: an inflected planned surface resolves to its headword first. */
function plannedHeadwords(plannedWords: string[], lookup: PassageLookup): Set<string> {
  const headwords = new Set<string>();
  for (const surface of plannedWords) {
    const entry = listEntry(surface, lookup);
    if (entry) headwords.add(entry.headword);
  }
  return headwords;
}

/** A list word token: the entry supplies the headword and, in zh-CN, the dictionary pinyin. */
function listToken(word: ListWord, context: TokenContext): PassageReaderToken {
  const { headword } = word.entry;
  const token: PassageReaderToken = { text: word.surface, wordLike: true, headword, planned: context.planned.has(headword) };
  if (context.pinyin) token.pinyin = word.entry.pronunciation;
  return token;
}

/** en-US: letter words (apostrophes and hyphens stay inside) are word tokens; digit runs and the gaps are plain text. */
function tokenizeEnglish(text: string, context: TokenContext): PassageReaderToken[] {
  const tokens: PassageReaderToken[] = [];
  let index = 0;
  for (const match of text.matchAll(EN_WORD)) {
    if (match.index > index) tokens.push(plainToken(text.slice(index, match.index)));
    const surface = match[0];
    tokens.push(englishToken(surface, context));
    index = match.index + surface.length;
  }
  if (index < text.length) tokens.push(plainToken(text.slice(index)));
  return tokens;
}

function englishToken(surface: string, context: TokenContext): PassageReaderToken {
  if (/\d/.test(surface)) return plainToken(surface);
  const entry = listEntry(surface, context.lookup);
  return entry ? listToken({ surface, entry }, context) : unknownWordToken(surface);
}

/** Greedy longest match across adjacent Han segments: the longest list word made of whole leading segments of
 *  `window`, so a known word the segmenter split (分|钟) is one token, as in the coverage checker. */
function longestMergedWord(window: string[], lookup: PassageLookup): (ListWord & { segments: number }) | undefined {
  let best: (ListWord & { segments: number }) | undefined;
  let surface = "";
  for (let count = 0; count < window.length && HAN_SEGMENT.test(window[count]!); count++) {
    surface += window[count];
    if (surface.length > MAX_MERGED_WORD_LENGTH) break;
    const entry = listEntry(surface, lookup);
    if (entry) best = { surface, entry, segments: count + 1 };
  }
  return best;
}

/** The longest list word that `rest` starts with, or undefined. */
function longestPrefixWord(rest: string, lookup: PassageLookup): ListWord | undefined {
  for (let end = rest.length; end > 0; end--) {
    const surface = rest.slice(0, end);
    const entry = listEntry(surface, lookup);
    if (entry) return { surface, entry };
  }
  return undefined;
}

/** A Han segment the list does not hold is re-split: the longest list-word prefix, then one token per leftover
 *  character, read by pinyin-pro. */
function reSplitHanSegment(segment: string, context: TokenContext): PassageReaderToken[] {
  const tokens: PassageReaderToken[] = [];
  const readings = pinyin(segment, { type: "array" });
  let index = 0;
  while (index < segment.length) {
    const word = longestPrefixWord(segment.slice(index), context.lookup);
    if (word) {
      tokens.push(listToken(word, context));
      index += word.surface.length;
    } else {
      tokens.push({ ...unknownWordToken(segment.charAt(index)), pinyin: readings[index]! });
      index += 1;
    }
  }
  return tokens;
}

type NonHanKind = "letter" | "digit" | "other";

const nonHanKindOf = (character: string): NonHanKind =>
  /\p{L}/u.test(character) ? "letter" : /[0-9]/.test(character) ? "digit" : "other";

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
    tokens.push(kind === "letter" ? unknownWordToken(run) : plainToken(run));
    index = end;
  }
  return tokens;
}

/** zh-CN tokens: the longest list word over adjacent segments, else the segment re-split; punctuation and spaces are plain text. */
function tokenizeMandarin(segments: string[], context: TokenContext): PassageReaderToken[] {
  const tokens: PassageReaderToken[] = [];
  for (let index = 0; index < segments.length;) {
    const segment = segments[index]!;
    // Every segment holds at least one character, so a word of MAX_MERGED_WORD_LENGTH spans at most that many.
    const merged = longestMergedWord(segments.slice(index, index + MAX_MERGED_WORD_LENGTH), context.lookup);
    if (merged) {
      tokens.push(listToken(merged, context));
      index += merged.segments;
      continue;
    }
    tokens.push(...(HAN_SEGMENT.test(segment) ? reSplitHanSegment(segment, context) : splitNonHanSegment(segment)));
    index += 1;
  }
  return tokens;
}

/** Every token of `text` in order, sharing the coverage checker's tokeniser: pinyin-pro `segment` with the modern
 *  dictionary and the greedy re-split for zh-CN, the word regex for en-US. */
export function tokenizePassageText(request: PassageTokenRequest): PassageReaderToken[] {
  const { locale, text, lookup } = request;
  const context: TokenContext = { lookup, planned: plannedHeadwords(request.plannedWords, lookup), pinyin: locale === "zh-CN" };
  if (locale === "en-US") return tokenizeEnglish(text, context);
  return tokenizeMandarin((request.segmenter ?? mandarinSegments)(text), context);
}
