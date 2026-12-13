import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
const NOT_REVIEWABLE = "This word has no meaning options to review yet.";
const CHOICE_REQUIRED = "A choice from 0 to 3 is required.";
const DISTRACTOR_COUNT = 3;
/** The file that remembers all graded submissions for each word. */
const REPLAY_FILE = "word-review-replays.json";

/** A banked word is due when it has never been scheduled or its schedule is past due. */
function wordDue(entry: BankWord, now: number): boolean {
  return entry.schedule === undefined || isReviewDue(entry.schedule, now);
}

/** The remembered identities of all processed submissions, per banked word. */
type ReplayIdentities = Record<string, string[]>;

/** The remembered identities; only a missing file remembers nothing — a corrupt one fails closed. */
function readReplayIdentities(dataDirectory: string): ReplayIdentities {
  const file = path.join(dataDirectory, REPLAY_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`The word review replay ledger ${REPLAY_FILE} is corrupt.`);
  }
  const identities: ReplayIdentities = {};
  for (const [key, identity] of Object.entries(value)) {
    if (typeof identity === "string") identities[key] = [identity];
    else if (Array.isArray(identity) && identity.every(item => typeof item === "string")) identities[key] = identity;
  }
  return identities;
}

/** Remember every graded submission so an older replay never rates a word twice. */
function writeReplayIdentity(dataDirectory: string, key: string, identity: string): void {
  const identities = readReplayIdentities(dataDirectory);
  identities[key] = [...(identities[key] ?? []), identity];
  const file = path.join(dataDirectory, REPLAY_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(identities, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

/** The identity of one learner attempt: the problem instance, the direction, the answer. */
function submissionIdentity(problemId: string, payload: WordReviewPayload, submission: unknown): string {
  const answer = isRecord(submission)
    ? payload.direction === "say-word" ? submission.recording : submission.choice
    : undefined;
  return createHash("sha256").update(JSON.stringify([problemId, payload.direction, answer])).digest("hex");
}

/** The same-band peers whose glosses differ from the correct gloss and from each other. */
function distractorGlosses(
  table: LanguageVocabulary,
  band: number,
  exclude: string,
  correctGloss: string,
  count: number,
): { headword: string; gloss: string }[] {
  if (table.status !== "ready") return [];
  const candidates: { headword: string; gloss: string }[] = [];
  for (const [headword, data] of table.words) {
    if (headword === exclude || data.band !== band) continue;
    const gloss = table.glosses[headword]?.[0];
    if (gloss === undefined) continue;
    candidates.push({ headword, gloss });
  }
  candidates.sort((left, right) => (left.headword < right.headword ? -1 : left.headword > right.headword ? 1 : 0));
  const chosen = new Set([correctGloss]);
  const distractors: { headword: string; gloss: string }[] = [];
  for (const candidate of candidates) {
    if (chosen.has(candidate.gloss)) continue;
    chosen.add(candidate.gloss);
    distractors.push(candidate);
    if (distractors.length === count) break;
  }
  return distractors;
}

export type WordReviewOptions = { options: string[]; correctIndex: number };

/** The built options, or the reason the word cannot be reviewed. */
type MeaningOptions = { built: WordReviewOptions } | { reason: "no-entry" | "no-gloss" | "too-few" };

/** The meaning options a word can be reviewed with, or the reason it cannot be reviewed. */
function buildMeaningOptions(vocabulary: Vocabulary, language: CoachLocale, headword: string): MeaningOptions {
  const found = lookupWord(vocabulary, language, headword);
  if (found.status !== "found") return { reason: "no-entry" };
  const correct = found.glosses[0];
  if (correct === undefined) return { reason: "no-gloss" };
  const distractors = distractorGlosses(vocabulary[language], found.band, found.headword, correct, DISTRACTOR_COUNT);
  if (distractors.length < DISTRACTOR_COUNT) return { reason: "too-few" };
  const entries = [{ headword: found.headword, gloss: correct }, ...distractors];
  entries.sort((left, right) => (left.headword < right.headword ? -1 : left.headword > right.headword ? 1 : 0));
  return {
    built: {
      options: entries.map(entry => entry.gloss),
      correctIndex: entries.findIndex(entry => entry.headword === found.headword),
    },
  };
}

/** The correct gloss plus three same-band distractor glosses, in a stable order; the correct one is identified by index. */
export function wordReviewOptions(vocabulary: Vocabulary, language: CoachLocale, headword: string): WordReviewOptions {
  const built = buildMeaningOptions(vocabulary, language, headword);
  if ("reason" in built) {
    if (built.reason === "no-entry") throw new Error("This word has no dictionary entry to review.");
    if (built.reason === "no-gloss") throw new Error("This word has no gloss to review.");
    throw new Error("Not enough same-band words to review this word.");
  }
  return built.built;
}

/** Whether the word can be posed: it needs a gloss, and the meaning directions also need three same-band peers. */
export function wordReviewable(vocabulary: Vocabulary, payload: WordReviewPayload): boolean {
  const built = buildMeaningOptions(vocabulary, payload.language, payload.headword);
  if ("built" in built) return true;
  return built.reason === "too-few" && payload.direction === "say-word";
}

function validateDueWord(payload: WordReviewPayload, deps: WordReviewProblemDeps): string[] | undefined {
  const entry = LearnerStore.load(deps.dataDirectory).bankWord(payload.language, payload.headword);
  if (!entry || entry.status !== "learning" || !wordDue(entry, deps.now())) return [NOT_DUE];
  if (!wordReviewable(deps.vocabulary, payload)) return [NOT_REVIEWABLE];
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
  if (!result.words.length) return Rating.Again;
  const scores: number[] = [];
  for (const word of result.words) {
    const score = lowestUnitScore(word);
    if (word.omitted || score === undefined) return Rating.Again;
    scores.push(score);
  }
  return ratingForScore(Math.min(...scores));
}

type Verdict = { rating: Grade; correct?: boolean; result?: ReadAloudResult };

/** The shared guard spoken review has: re-read the bank entry after any await, and never rate a word twice. */
function rateAndObserve(
  payload: WordReviewPayload,
  verdict: Verdict,
  deps: WordReviewProblemDeps,
  problemId: string,
  submission: unknown,
): WordReviewObservation {
  const store = LearnerStore.load(deps.dataDirectory);
  const entry = store.bankWord(payload.language, payload.headword);
  if (!entry) throw new Error(NOT_DUE);
  const fields = {
    ...(verdict.correct === undefined ? {} : { correct: verdict.correct }),
    ...(verdict.result === undefined ? {} : { result: verdict.result }),
  };
  const unrated = { ...fields, review: { word: payload.headword, rating: null, due: entry.schedule?.due ?? null } };
  if (entry.status === "known") return unrated;
  const key = `${payload.language} ${payload.headword}`;
  const identity = submissionIdentity(problemId, payload, submission);
  if (readReplayIdentities(deps.dataDirectory)[key]?.includes(identity)) return unrated;
  if (!wordDue(entry, deps.now())) return unrated;
  const updated = store.rateWord(payload.language, payload.headword, verdict.rating, deps.now());
  writeReplayIdentity(deps.dataDirectory, key, identity);
  return { ...fields, review: { word: payload.headword, rating: reviewRatingLabel(verdict.rating), due: updated.schedule!.due } };
}

function processMeaning(payload: WordReviewPayload, context: PluginProblemProcessingContext<unknown, unknown>, deps: WordReviewProblemDeps): WordReviewObservation {
  const options = wordReviewOptions(deps.vocabulary, payload.language, payload.headword);
  const correct = readChoice(context.submission) === options.correctIndex;
  return rateAndObserve(payload, { rating: correct ? Rating.Good : Rating.Again, correct }, deps, context.problemId, context.submission);
}

async function processSayWord(payload: WordReviewPayload, context: PluginProblemProcessingContext<unknown, unknown>, deps: WordReviewProblemDeps): Promise<WordReviewObservation> {
  const judged = await deps.judge(payload.language).assess(readRecording(context.submission), payload.headword, payload.language, context.signal);
  const result = gradeReadAloud(payload.headword, payload.language, judged);
  if (result.status !== "ok") return { result, review: { word: payload.headword, rating: null, due: null } };
  return rateAndObserve(payload, { rating: ratingForSayWord(result), result }, deps, context.problemId, context.submission);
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
