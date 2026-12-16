import type { CoachLocale, WordAssessment } from "./judge-types.ts";
import type { PassageSegmenter } from "./passage-coverage.ts";
import { tokenizePassageText } from "./passage-tokens.ts";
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

/** A recognised piece (word or token), normalised, at its offset in the normalised recognised text. */
type Piece = { text: string; start: number };

function piecesOf(texts: string[]): Piece[] {
  let start = 0;
  return texts.map(raw => {
    const piece = { text: normalizeSpoken(raw), start };
    start += piece.text.length;
    return piece;
  });
}

/**
 * The Azure word that covers the matched piece: Azure's words are laid along the normalised recognised text in order,
 * and the one whose span holds the piece's first character is the match (和朋友 for 朋友; "art", not "party", for art).
 * Null when no Azure word covers it.
 */
function coveringWord(words: WordAssessment[], pieces: Piece[], matched: Piece): WordAssessment | null {
  const whole = pieces.map(piece => piece.text).join("");
  let cursor = 0;
  for (const word of words) {
    const text = normalizeSpoken(word.word);
    const at = text ? whole.indexOf(text, cursor) : -1;
    if (at < 0) continue;
    if (matched.start < at) return null;
    if (matched.start < at + text.length) return word;
    cursor = at + text.length;
  }
  return null;
}

/** Headword through the English word data; a word without an entry stands for itself. */
function englishHeadword(vocabulary: Vocabulary, word: string): string {
  const entry = lookupWord(vocabulary, "en-US", word);
  return entry.status === "found" ? entry.headword : word;
}

/** en-US: the recognised words, and the first whose headword is the target's. */
function matchEnglish(input: UnderstoodInput, target: string): { pieces: Piece[]; matched?: Piece } {
  const wanted = englishHeadword(input.vocabulary, target);
  const pieces = piecesOf(input.recognised.split(/\s+/));
  return { pieces, matched: pieces.find(piece => piece.text && englishHeadword(input.vocabulary, piece.text) === wanted) };
}

/** zh-CN: the reader's tokens (segments merged into list words, as the passage showed them), and the first word token
 *  that is the whole target, so 我 is never found inside 我们. Unreadable word data cannot be tokenised. */
function matchChinese(input: UnderstoodInput, target: string): { pieces: Piece[]; matched?: Piece } {
  const tokens = tokenizePassageText({
    locale: "zh-CN",
    text: input.recognised,
    lookup: surface => {
      const entry = lookupWord(input.vocabulary, "zh-CN", surface);
      if (entry.status === "unavailable") throw new Error(entry.reason);
      return entry;
    },
    plannedWords: [],
    segmenter: input.segmenter,
  });
  const pieces = piecesOf(tokens.map(token => token.text));
  return { pieces, matched: pieces.find(piece => piece.text === target) };
}

/**
 * Whether the sentence held the target, and the Azure scores of the unit that matched. Matching is on whole
 * tokens (zh-CN, the reader's tokens) or headwords (en-US), never a bare substring; a match no Azure word covers
 * counts as understood with no unit scores.
 */
export function findTargetWord(input: UnderstoodInput): { understood: boolean; word: WordAssessment | null } {
  const target = normalizeSpoken(input.targetWord);
  const { pieces, matched } = input.locale === "zh-CN" ? matchChinese(input, target) : matchEnglish(input, target);
  if (matched === undefined) return { understood: false, word: null };
  return { understood: true, word: coveringWord(input.words, pieces, matched) };
}
