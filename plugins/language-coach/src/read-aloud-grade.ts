import type { AssessmentResult, CoachLocale, PhonemeAssessment, SyllableAssessment, WordAssessment } from "./judge-types.ts";
import { expectedPronunciation } from "./pronunciation.ts";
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

/** Align the judge's words with the expected words: by written form first, then in order. */
function alignJudgeWords(expected: string[], judged: WordAssessment[]): (WordAssessment | undefined)[] {
  const remaining = [...judged];
  const slots: (WordAssessment | undefined)[] = new Array(expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    const key = spokenKey(expected[index]!);
    if (!key) continue;
    const match = remaining.findIndex(entry => spokenKey(entry.word) === key);
    if (match >= 0) slots[index] = remaining.splice(match, 1)[0];
  }
  for (let index = 0; index < expected.length; index += 1) slots[index] ??= remaining.shift();
  return slots;
}

/** Score one expected word against the judge's word entry, when one aligned to it. */
function scoreWord(word: string, locale: CoachLocale, judged: WordAssessment | undefined): WordScore {
  const expected = expectedPronunciation(word, locale);
  if (expected.kind === "missing") {
    return judged
      ? { word: judged.word, score: judged.score, noDictionaryPronunciation: true }
      : { word, score: 0, noDictionaryPronunciation: true };
  }
  const score = judged?.score ?? 0;
  if (expected.kind === "syllables") {
    const judgedSyllables = judgedSyllablesOf(judged);
    // Per-syllable detail only when the judge scored every syllable; a count mismatch cannot be paired.
    if (judgedSyllables.length !== expected.pinyin.length) return { word, score };
    return {
      word,
      score,
      syllables: expected.pinyin.map((pinyin, index) => ({
        syllable: String(index + 1),
        pinyin,
        score: judgedSyllables[index]?.score ?? 0,
      })),
    };
  }
  const judgedPhonemes = judgedPhonemesOf(judged);
  // Per-phoneme detail only when the judge scored every phoneme; a count mismatch cannot be paired.
  if (judgedPhonemes.length !== expected.ipa.length) return { word, score };
  return {
    word,
    score,
    phonemes: expected.ipa.map((phoneme, index) => ({
      phoneme,
      score: judgedPhonemes[index]?.score ?? 0,
      heard: judgedPhonemes[index]?.heard[0] ?? phoneme,
    })),
  };
}

/** Grade one recorded clip: align the judge's words with the dictionary's
 *  expected pronunciations. Never consults a model. */
export function gradeReadAloud(text: string, locale: CoachLocale, judge: AssessmentResult): ReadAloudResult {
  if (judge.status === "unavailable") return judge;
  const words = splitWords(text);
  const aligned = alignJudgeWords(words, judge.words);
  return {
    status: "ok",
    version: RESULT_VERSION,
    words: words.map((word, index) => scoreWord(word, locale, aligned[index])),
  };
}

/** The saved result version, re-exported for renderer tests. */
export const READ_ALOUD_RESULT_VERSION = RESULT_VERSION;
