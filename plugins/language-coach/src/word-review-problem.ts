import type {
  PluginProblemProcessingContext,
  PluginProblemSubmissionValidationContext,
  PluginProblemTypeDefinition,
  PluginProblemValidationContext,
} from "learnharness-plugin-api";
import { Rating } from "ts-fsrs";
import { readRecording } from "./audio-input.ts";
import type { CoachLocale, PronunciationJudge } from "./judge-types.ts";
import { isRecord } from "./json-record.ts";
import { LearnerStore, type BankWord } from "./learner-store.ts";
import type { ReadAloudResult, WordScore } from "./read-aloud-contract.ts";
import { gradeReadAloud } from "./read-aloud-grade.ts";
import { isReviewDue, ratingForScore, reviewRatingLabel, type Grade } from "./review-schedule.ts";
import { lookupWord, type LanguageVocabulary, type Vocabulary } from "./vocab-lookup.ts";
import {
  readWordReviewPayload,
  wordReviewProblemDefinition,
  type WordReviewObservation,
  type WordReviewPayload,
} from "./word-review-contract.ts";

export type WordReviewProblemDeps = {
  dataDirectory: string;
  vocabulary: Vocabulary;
  judge: (language: CoachLocale) => PronunciationJudge;
  now: () => number;
};

const NOT_DUE = "That word is not due.";
const CHOICE_REQUIRED = "A choice from 0 to 3 is required.";
const DISTRACTOR_COUNT = 3;

/** A banked word is due when it has never been scheduled or its schedule is past due. */
function wordDue(entry: BankWord, now: number): boolean {
  return entry.schedule === undefined || isReviewDue(entry.schedule, now);
}

function validateDueWord(payload: WordReviewPayload, deps: WordReviewProblemDeps): string[] | undefined {
  const entry = LearnerStore.load(deps.dataDirectory).bankWord(payload.language, payload.headword);
  if (!entry || entry.status !== "learning" || !wordDue(entry, deps.now())) return [NOT_DUE];
  return undefined;
}

function validateWordReviewSubmission(payload: WordReviewPayload, submission: unknown): string[] | undefined {
  if (payload.direction === "say-word") {
    if (!isRecord(submission) || typeof submission.recording !== "string" || !submission.recording.trim()) {
      return ["A recording is required."];
    }
    return undefined;
  }
  if (!isRecord(submission) || !Number.isInteger(submission.choice)) return [CHOICE_REQUIRED];
  const choice = submission.choice as number;
  return choice >= 0 && choice <= 3 ? undefined : [CHOICE_REQUIRED];
}

function distractorGlosses(table: LanguageVocabulary, band: number, exclude: string, count: number): { headword: string; gloss: string }[] {
  if (table.status !== "ready") return [];
  const candidates: { headword: string; gloss: string }[] = [];
  for (const [headword, data] of table.words) {
    if (headword === exclude || data.band !== band) continue;
    const gloss = table.glosses[headword]?.[0];
    if (gloss === undefined) continue;
    candidates.push({ headword, gloss });
  }
  candidates.sort((left, right) => (left.headword < right.headword ? -1 : left.headword > right.headword ? 1 : 0));
  return candidates.slice(0, count);
}

export type WordReviewOptions = { options: string[]; correctIndex: number };

/** The correct gloss plus three same-band distractor glosses, in a stable order; the correct one is identified by index. */
export function wordReviewOptions(vocabulary: Vocabulary, language: CoachLocale, headword: string): WordReviewOptions {
  const found = lookupWord(vocabulary, language, headword);
  if (found.status !== "found") throw new Error("This word has no dictionary entry to review.");
  const correct = found.glosses[0];
  if (correct === undefined) throw new Error("This word has no gloss to review.");
  const distractors = distractorGlosses(vocabulary[language], found.band, found.headword, DISTRACTOR_COUNT);
  if (distractors.length < DISTRACTOR_COUNT) throw new Error("Not enough same-band words to review this word.");
  const entries = [{ headword: found.headword, gloss: correct }, ...distractors];
  entries.sort((left, right) => (left.headword < right.headword ? -1 : left.headword > right.headword ? 1 : 0));
  return {
    options: entries.map(entry => entry.gloss),
    correctIndex: entries.findIndex(entry => entry.headword === found.headword),
  };
}

function readChoice(submission: unknown): number {
  if (!isRecord(submission) || !Number.isInteger(submission.choice)) throw new Error(CHOICE_REQUIRED);
  const choice = submission.choice as number;
  if (choice < 0 || choice > 3) throw new Error(CHOICE_REQUIRED);
  return choice;
}

/** The lowest per-unit score the judge gave the word; undefined when it scored no unit. */
function lowestUnitScore(word: WordScore): number | undefined {
  const scores = [
    ...(word.phonemes ?? []).map(phoneme => phoneme.score),
    ...(word.syllables ?? []).flatMap(syllable => syllable.score === undefined ? [] : [syllable.score]),
  ];
  return scores.length ? Math.min(...scores) : undefined;
}

/** Say-word rating: omitted or unscored is Again, then the existing weakness/Easy score bands. */
function ratingForSayWord(result: Extract<ReadAloudResult, { status: "ok" }>): Grade {
  const word = result.words[0];
  if (!word || word.omitted) return Rating.Again;
  const lowest = lowestUnitScore(word);
  return lowest === undefined ? Rating.Again : ratingForScore(lowest);
}

type Verdict = { rating: Grade; correct?: boolean; result?: ReadAloudResult };

/** The shared guard spoken review has: re-read the bank entry after any await, and never rate a word twice. */
function rateAndObserve(payload: WordReviewPayload, verdict: Verdict, deps: WordReviewProblemDeps): WordReviewObservation {
  const store = LearnerStore.load(deps.dataDirectory);
  const entry = store.bankWord(payload.language, payload.headword);
  if (!entry || entry.status !== "learning") throw new Error(NOT_DUE);
  const fields = {
    ...(verdict.correct === undefined ? {} : { correct: verdict.correct }),
    ...(verdict.result === undefined ? {} : { result: verdict.result }),
  };
  if (!wordDue(entry, deps.now())) {
    return { ...fields, review: { word: payload.headword, rating: null, due: entry.schedule?.due ?? null } };
  }
  const updated = store.rateWord(payload.language, payload.headword, verdict.rating, deps.now());
  return { ...fields, review: { word: payload.headword, rating: reviewRatingLabel(verdict.rating), due: updated.schedule!.due } };
}

function processMeaning(payload: WordReviewPayload, context: PluginProblemProcessingContext<unknown, unknown>, deps: WordReviewProblemDeps): WordReviewObservation {
  const options = wordReviewOptions(deps.vocabulary, payload.language, payload.headword);
  const correct = readChoice(context.submission) === options.correctIndex;
  return rateAndObserve(payload, { rating: correct ? Rating.Good : Rating.Again, correct }, deps);
}

async function processSayWord(payload: WordReviewPayload, context: PluginProblemProcessingContext<unknown, unknown>, deps: WordReviewProblemDeps): Promise<WordReviewObservation> {
  const judged = await deps.judge(payload.language).assess(readRecording(context.submission), payload.headword, payload.language, context.signal);
  const result = gradeReadAloud(payload.headword, payload.language, judged);
  if (result.status !== "ok") return { result, review: { word: payload.headword, rating: null, due: null } };
  return rateAndObserve(payload, { rating: ratingForSayWord(result), result }, deps);
}

/** The practice problem type: a due banked word, graded by the same judge as a read-aloud drill. */
export function createWordReviewProblem(deps: WordReviewProblemDeps): PluginProblemTypeDefinition {
  return {
    ...wordReviewProblemDefinition,
    validateProblem(context: PluginProblemValidationContext<unknown>) {
      return validateDueWord(readWordReviewPayload(context.input.payload), deps);
    },
    validateSubmission(context: PluginProblemSubmissionValidationContext<unknown, unknown>) {
      return validateWordReviewSubmission(readWordReviewPayload(context.input.payload), context.submission);
    },
    processSubmission(context: PluginProblemProcessingContext<unknown, unknown>) {
      const payload = readWordReviewPayload(context.input.payload);
      return payload.direction === "say-word" ? processSayWord(payload, context, deps) : processMeaning(payload, context, deps);
    },
  };
}
