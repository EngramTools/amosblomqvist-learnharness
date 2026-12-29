import type { AssessmentResult, CoachLocale, PhonemeAssessment, SyllableAssessment, WordAssessment } from "./judge-types.ts";
import { expectedPronunciation, type ExpectedPronunciation } from "./pronunciation.ts";
import { RESULT_VERSION, type ReadAloudResult, type SyllableScore, type WordScore } from "./read-aloud-contract.ts";
import { isToneSyllable, toneMarkedPinyin } from "./sapi-syllable.ts";
import { alignSyllables } from "./syllable-alignment.ts";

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

/** Match each token to a judged word with the same written form, taking the first unused match. */
function matchByWrittenForm(expected: string[], remaining: WordAssessment[]): (WordAssessment | undefined)[] {
  return expected.map(word => {
    const key = spokenKey(word);
    if (!key) return undefined;
    const match = remaining.findIndex(entry => spokenKey(entry.word) === key);
    return match >= 0 ? remaining.splice(match, 1)[0] : undefined;
  });
}

/** Fill unmatched tokens in order; a Mandarin match must be as long as the token (providers score per character). */
function matchInOrder(
  expected: string[],
  remaining: WordAssessment[],
  locale: CoachLocale,
  filled: (WordAssessment | undefined)[],
): (WordAssessment | undefined)[] {
  return expected.map((word, index) => {
    if (filled[index]) return undefined;
    const next = remaining.findIndex(entry => locale !== "zh-CN" || sameLength(entry.word, word));
    return next >= 0 ? remaining.splice(next, 1)[0] : undefined;
  });
}

/**
 * Align the judge's words with the expected words: by written form first, then in order.
 * Mandarin providers may score per character, so an in-order Mandarin match must be as long as the token.
 */
function alignJudgeWords(expected: string[], judged: WordAssessment[], locale: CoachLocale): (WordAssessment | undefined)[] {
  const remaining = [...judged];
  const byForm = matchByWrittenForm(expected, remaining);
  const inOrder = matchInOrder(expected, remaining, locale, byForm);
  return byForm.map((slot, index) => slot ?? inOrder[index]);
}

/**
 * One token's judged entries as a single entry. A lone entry is used as it is, so an omitted word stays
 * omitted. For several, the score is their mean, but only when every one was spoken and scored: an
 * omitted or unscored member leaves the token with no entry, never a mean that hides it.
 */
function groupEntry(word: string, group: WordAssessment[]): WordAssessment | undefined {
  if (group.length === 1) return group[0];
  const scores: number[] = [];
  for (const entry of group) {
    if (entry.omitted || entry.score === undefined) return undefined;
    scores.push(entry.score);
  }
  return scores.length === 0 ? undefined : { word, score: scores.reduce((sum, score) => sum + score, 0) / scores.length };
}

/**
 * Per-character Mandarin providers give one judged word entry per syllable, so a token's entries
 * are the slice at its own spoken positions. Only applies when every judged entry is accounted
 * for; any other shape falls back to the written-form pass.
 */
function alignBySpokenPosition(words: string[], expected: ExpectedPronunciation[], judged: WordAssessment[]): (WordAssessment | undefined)[] {
  const counts = expected.map(entry => entry.kind === "syllables" ? entry.pinyin.length : 0);
  if (counts.reduce((sum, count) => sum + count, 0) !== judged.length) return expected.map(() => undefined);
  let offset = 0;
  return counts.map((count, index) => {
    const group = groupEntry(words[index]!, judged.slice(offset, offset + count));
    offset += count;
    return group;
  });
}

/** One token's share of the judge's syllables; a hole is an expected syllable with no judged partner. */
type SyllableRun = (SyllableAssessment | undefined)[];

/**
 * The judge's flat syllable list cut into one run per drill token. Equal counts pair by position;
 * otherwise only syllables that name themselves can be aligned to the dictionary's.
 */
function sliceSyllables(expected: ExpectedPronunciation[], flat: SyllableAssessment[]): (SyllableRun | undefined)[] {
  const pinyin = expected.flatMap(entry => entry.kind === "syllables" ? entry.pinyin : []);
  const paired = pinyin.length === flat.length ? flat : alignSyllables(pinyin, flat);
  if (pinyin.length === 0 || !paired) return expected.map(() => undefined);
  let offset = 0;
  return expected.map(entry => {
    if (entry.kind !== "syllables") return undefined;
    const run = paired.slice(offset, offset + entry.pinyin.length);
    offset += entry.pinyin.length;
    return run;
  });
}

/** A word whose own score the judge never gave carries no score: unavailable is not zero. */
function withScore(word: string, score: number | undefined): WordScore {
  return score === undefined ? { word } : { word, score };
}

/**
 * The judge's own syllable, when it names its tone (Azure's SAPI ids): the id it recorded and
 * the pinyin that id stands for. A judge that labels its syllables differently keeps the
 * dictionary's expected pinyin.
 */
function toneSyllable(syllable: SyllableAssessment): { syllable: string; pinyin: string } | undefined {
  const id = syllable.syllable.trim();
  if (!isToneSyllable(id)) return undefined;
  return { syllable: id, pinyin: toneMarkedPinyin(id) };
}

/** The mean of the syllable scores the judge actually gave; an unscored syllable is not a zero. */
function meanScoredSyllables(syllables: SyllableRun): number | undefined {
  const scores = syllables.flatMap(syllable => syllable?.score === undefined ? [] : [syllable.score]);
  return scores.length === 0 ? undefined : scores.reduce((sum, score) => sum + score, 0) / scores.length;
}

/**
 * A one-token drill whose unnamed syllables differ in count from the dictionary's cannot say which
 * character each belongs to, but all of them are this token's, so their mean is its score.
 * Partial coverage is intended: the mean covers the syllables the judge returned and leaves the
 * characters it did not return out rather than counting them as zero.
 */
function unpairedScore(expected: ExpectedPronunciation[], flat: SyllableAssessment[]): number | undefined {
  const only = expected.length === 1 ? expected[0] : undefined;
  if (only?.kind !== "syllables" || only.pinyin.length === flat.length) return undefined;
  return flat.every(syllable => isToneSyllable(syllable.syllable)) ? undefined : meanScoredSyllables(flat);
}

/** One graded syllable for the card: the judge's own label and score, or none when it did not score it. */
function scoredSyllable(syllable: SyllableAssessment, index: number, pinyin: string): SyllableScore {
  // A judge that names the tone of every syllable (Azure's SAPI ids) is bound as it recorded it.
  const bound = toneSyllable(syllable);
  const entry: SyllableScore = {
    syllable: bound?.syllable ?? String(index + 1),
    pinyin: bound?.pinyin ?? pinyin,
  };
  return syllable.score === undefined ? entry : { ...entry, score: syllable.score };
}

/** Score a token the dictionary gives pinyin for: per-syllable detail, or the run the judge aligned to it. */
function scoreSyllableWord(word: string, judged: WordAssessment | undefined, run: SyllableRun | undefined, unpaired: number | undefined, expected: ExpectedPronunciation & { kind: "syllables" }): WordScore {
  const own = judgedSyllablesOf(judged);
  // The judged word's own syllables when they number as expected, else the run paired to this token.
  const judgedSyllables = own.length === expected.pinyin.length ? own : run;
  if (!judgedSyllables) {
    const score = judged?.score ?? unpaired;
    // There is a score but the syllables cannot be paired with the dictionary's (none, or too unlike
    // them to align): say so, for a word of any length.
    return score !== undefined ? { ...withScore(word, score), noSyllableDetail: true } : { word };
  }
  // A per-character provider gives no word score; the word's score is then the mean of its scored characters'.
  const score = judged?.score ?? meanScoredSyllables(judgedSyllables);
  return {
    ...withScore(word, score),
    // An unpaired syllable keeps its dictionary pinyin and no score.
    syllables: expected.pinyin.map((pinyin, index) => {
      const syllable = judgedSyllables[index];
      return syllable ? scoredSyllable(syllable, index, pinyin) : { syllable: String(index + 1), pinyin };
    }),
  };
}

/** Score a token the dictionary gives IPA for: per-phoneme detail only when the judge scored every phoneme. */
function scorePhonemeWord(word: string, judged: WordAssessment | undefined, expected: ExpectedPronunciation & { kind: "phonemes" }): WordScore {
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

/** Score one expected word against the judge's word entry and syllable run, when they aligned to it. */
function scoreWord(word: string, locale: CoachLocale, judged: WordAssessment | undefined, run: SyllableRun | undefined, unpaired: number | undefined): WordScore {
  if (judged?.omitted) return { word, omitted: true };
  const expected = expectedPronunciation(word, locale);
  if (expected.kind === "missing") {
    return judged
      ? { ...withScore(judged.word, judged.score), noDictionaryPronunciation: true }
      : { word, noDictionaryPronunciation: true };
  }
  if (expected.kind === "syllables") return scoreSyllableWord(word, judged, run, unpaired, expected);
  return scorePhonemeWord(word, judged, expected);
}

/** Grade one recorded clip: align the judge's words with the dictionary's
 *  expected pronunciations. Never consults a model. */
export function gradeReadAloud(text: string, locale: CoachLocale, judge: AssessmentResult): ReadAloudResult {
  if (judge.status === "unavailable") return judge;
  const words = splitWords(text);
  const expected = words.map(word => expectedPronunciation(word, locale));
  // Per-character Mandarin providers line up with the drill's syllables; only then bind positionally.
  const positional = locale === "zh-CN" ? alignBySpokenPosition(words, expected, judge.words) : [];
  const aligned = positional.every(slot => slot === undefined)
    ? alignJudgeWords(words, judge.words, locale)
    : positional;
  const flat = locale === "zh-CN" ? judge.syllables ?? [] : [];
  const runs = sliceSyllables(expected, flat);
  const unpaired = unpairedScore(expected, flat);
  return {
    status: "ok",
    version: RESULT_VERSION,
    words: words.map((word, index) => scoreWord(word, locale, aligned[index], runs[index], unpaired)),
  };
}

/** The saved result version, re-exported for renderer tests. */
export const READ_ALOUD_RESULT_VERSION = RESULT_VERSION;
