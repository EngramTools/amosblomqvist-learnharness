import type { AssessmentResult, CoachLocale, PhonemeAssessment, SyllableAssessment, WordAssessment } from "./judge-types.ts";
import { expectedPronunciation, type ExpectedPronunciation } from "./pronunciation.ts";
import { RESULT_VERSION, type ReadAloudResult, type WordScore } from "./read-aloud-contract.ts";

/** Learner-visible tokens: split on whitespace, keeping the written form for display. */
export function splitWords(text: string): string[] {
  return text.split(/\s+/).filter(word => word !== "");
}

/** The judge adds per-phoneme and per-syllable detail to its word entries on ok results. */

function judgedPhonemesOf(judged: WordAssessment | undefined): PhonemeAssessment[] {
  return judged && "phonemes" in judged && Array.isArray(judged.phonemes) ? (judged.phonemes as PhonemeAssessment[]) : [];
}

function judgedSyllablesOf(judged: WordAssessment | undefined): SyllableAssessment[] {
  return judged && "syllables" in judged && Array.isArray(judged.syllables) ? (judged.syllables as SyllableAssessment[]) : [];
}

/** Reduce a token to the form the judge reports words under: lower-case, without punctuation. */
function spokenKey(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}'’-]/gu, "");
}

/** One written character is one Mandarin syllable, so a judged word of another length is not this token. */
function sameLength(left: string, right: string): boolean {
  return Array.from(spokenKey(left)).length === Array.from(spokenKey(right)).length;
}

/**
 * Align the judge's words with the expected words: by written form first, then in order.
 * Mandarin providers may score per character, so an in-order Mandarin match must be as long as the token.
 */
function alignJudgeWords(expected: string[], judged: WordAssessment[], locale: CoachLocale): (WordAssessment | undefined)[] {
  const remaining = [...judged];
  const slots: (WordAssessment | undefined)[] = new Array(expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    const key = spokenKey(expected[index]!);
    if (!key) continue;
    const match = remaining.findIndex(entry => spokenKey(entry.word) === key);
    if (match >= 0) slots[index] = remaining.splice(match, 1)[0];
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (slots[index]) continue;
    const next = remaining.findIndex(entry => locale !== "zh-CN" || sameLength(entry.word, expected[index]!));
    if (next >= 0) slots[index] = remaining.splice(next, 1)[0];
  }
  return slots;
}

/**
 * The judge's flat syllable list cut into one run per drill token. It only lines up when the
 * judge scored exactly the syllables the drill expects; a count mismatch cannot be paired.
 */
function sliceSyllables(expected: ExpectedPronunciation[], flat: SyllableAssessment[]): (SyllableAssessment[] | undefined)[] {
  const counts = expected.map(entry => entry.kind === "syllables" ? entry.pinyin.length : 0);
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total === 0 || total !== flat.length) return expected.map(() => undefined);
  let offset = 0;
  return counts.map(count => {
    const run = flat.slice(offset, offset + count);
    offset += count;
    return count > 0 ? run : undefined;
  });
}

/** A word whose own score the judge never gave carries no score: unavailable is not zero. */
function withScore(word: string, score: number | undefined): WordScore {
  return score === undefined ? { word } : { word, score };
}

/** Score one expected word against the judge's word entry and syllable run, when they aligned to it. */
function scoreWord(word: string, locale: CoachLocale, judged: WordAssessment | undefined, run: SyllableAssessment[] | undefined): WordScore {
  if (judged?.omitted) return { word, omitted: true };
  const expected = expectedPronunciation(word, locale);
  if (expected.kind === "missing") {
    return judged
      ? { ...withScore(judged.word, judged.score), noDictionaryPronunciation: true }
      : { word, noDictionaryPronunciation: true };
  }
  if (expected.kind === "syllables") {
    const own = judgedSyllablesOf(judged);
    // Per-syllable detail only when the judge scored every syllable; a count mismatch cannot be paired.
    const judgedSyllables = own.length === expected.pinyin.length ? own : run;
    if (!judgedSyllables) return withScore(word, judged?.score);
    // A per-character provider gives no word score; the word's score is then the mean of its characters'.
    const score = judged?.score ?? judgedSyllables.reduce((sum, syllable) => sum + syllable.score, 0) / judgedSyllables.length;
    return {
      ...withScore(word, score),
      syllables: judgedSyllables.map((syllable, index) => ({
        syllable: String(index + 1),
        pinyin: expected.pinyin[index]!,
        score: syllable.score,
      })),
    };
  }
  const judgedPhonemes = judgedPhonemesOf(judged);
  // Per-phoneme detail only when the judge scored every phoneme; a count mismatch cannot be paired.
  if (judgedPhonemes.length !== expected.ipa.length) return withScore(word, judged?.score);
  return {
    ...withScore(word, judged?.score),
    phonemes: judgedPhonemes.map((sound, index) => {
      const heard = sound.heard[0];
      // What was heard comes only from the judge; with none reported it is omitted, never the expected sound.
      return heard === undefined
        ? { phoneme: expected.ipa[index]!, score: sound.score }
        : { phoneme: expected.ipa[index]!, score: sound.score, heard };
    }),
  };
}

/** Grade one recorded clip: align the judge's words with the dictionary's
 *  expected pronunciations. Never consults a model. */
export function gradeReadAloud(text: string, locale: CoachLocale, judge: AssessmentResult): ReadAloudResult {
  if (judge.status === "unavailable") return judge;
  const words = splitWords(text);
  const aligned = alignJudgeWords(words, judge.words, locale);
  const runs = locale === "zh-CN"
    ? sliceSyllables(words.map(word => expectedPronunciation(word, locale)), judge.syllables ?? [])
    : [];
  return {
    status: "ok",
    version: RESULT_VERSION,
    words: words.map((word, index) => scoreWord(word, locale, aligned[index], runs[index])),
  };
}

/** The saved result version, re-exported for renderer tests. */
export const READ_ALOUD_RESULT_VERSION = RESULT_VERSION;
