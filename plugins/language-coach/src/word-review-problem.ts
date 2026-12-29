import { createHash, randomUUID } from "node:crypto";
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
const REPLAY_UNREADABLE = "The word review history is unreadable.";
const DISTRACTOR_COUNT = 3;
/** The file that remembers the graded submissions for each word. */
const REPLAY_FILE = "word-review-replays.json";

/** A banked word is due when it has never been scheduled or its schedule is past due. */
function wordDue(entry: BankWord, now: number): boolean {
  return entry.schedule === undefined || isReviewDue(entry.schedule, now);
}

/** The remembered identities of processed submissions, per banked word. */
type ReplayIdentities = Record<string, string[]>;

function replayIdentityList(value: unknown): string[] {
  if (Array.isArray(value) && value.every(item => typeof item === "string")) return value;
  throw new Error(REPLAY_UNREADABLE);
}

/** The remembered identities. A missing file remembers nothing; an unreadable one throws, because
 *  counting it as empty could rate a replayed submission twice. */
function readReplayIdentities(dataDirectory: string): ReplayIdentities {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dataDirectory, REPLAY_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(REPLAY_UNREADABLE, { cause: error });
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(REPLAY_UNREADABLE, { cause: error });
  }
  if (!isRecord(value)) throw new Error(REPLAY_UNREADABLE);
  return Object.fromEntries(Object.entries(value).map(([key, identities]) => [key, replayIdentityList(identities)]));
}

/** Remember every graded submission of a learning word, so no replay rates it twice however old; a word that became
 *  known is never rated again, so its entry is dropped. Written atomically like the learner store. */
function writeReplayIdentity(dataDirectory: string, key: string, identity: string, known: boolean): void {
  const identities = readReplayIdentities(dataDirectory);
  if (known) delete identities[key];
  else identities[key] = [...(identities[key] ?? []), identity];
  const file = path.join(dataDirectory, REPLAY_FILE);
  const temporary = path.join(dataDirectory, `.${REPLAY_FILE}-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(identities, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** One learner attempt at a posed problem. */
type Attempt = { problemId: string; payload: WordReviewPayload; submission: unknown };

function submittedAnswer(direction: WordReviewPayload["direction"], submission: unknown): unknown {
  if (!isRecord(submission)) return undefined;
  return direction === "say-word" ? submission.recording : submission.choice;
}

/** The identity of one learner attempt: the problem instance, the direction, the answer. */
function submissionIdentity(attempt: Attempt): string {
  const { problemId, payload, submission } = attempt;
  return createHash("sha256").update(JSON.stringify([problemId, payload.direction, submittedAnswer(payload.direction, submission)])).digest("hex");
}

type Peer = { headword: string; gloss: string };

const bandPeers = new WeakMap<LanguageVocabulary, Map<number, Peer[]>>();

function groupPeersByBand(table: Extract<LanguageVocabulary, { status: "ready" }>): Map<number, Peer[]> {
  const bands = new Map<number, Peer[]>();
  for (const [headword, data] of table.words) {
    const gloss = table.glosses[headword]?.[0];
    if (gloss === undefined) continue;
    const peers = bands.get(data.band) ?? [];
    peers.push({ headword, gloss });
    bands.set(data.band, peers);
  }
  for (const peers of bands.values()) peers.sort((left, right) => (left.headword < right.headword ? -1 : 1));
  return bands;
}

/** A band's glossed headwords in code-point order, grouped once per loaded dictionary. */
function peersOf(table: LanguageVocabulary, band: number): Peer[] {
  if (table.status !== "ready") return [];
  let bands = bandPeers.get(table);
  if (!bands) {
    bands = groupPeersByBand(table);
    bandPeers.set(table, bands);
  }
  return bands.get(band) ?? [];
}

/** Stable per-headword numbers: where the walk over the band starts, its stride, and the correct option's position. */
type OptionSeed = { start: number; stride: number; position: number };

function optionSeed(language: CoachLocale, headword: string): OptionSeed {
  const digest = createHash("sha256").update(JSON.stringify([language, headword])).digest();
  return { start: digest.readUInt32BE(0), stride: digest.readUInt32BE(4), position: digest.readUInt32BE(8) };
}

const greatestCommonDivisor = (left: number, right: number): number => (right === 0 ? left : greatestCommonDivisor(right, left % right));

/** A stride coprime with the band size, so the walk visits every peer once. */
function coprimeStride(seed: number, size: number): number {
  if (size < 3) return 1;
  let stride = 1 + (seed % (size - 1));
  while (greatestCommonDivisor(stride, size) !== 1) stride = (stride % (size - 1)) + 1;
  return stride;
}

/** Three same-band peers whose glosses differ from the correct gloss and each other, picked by a headword-seeded walk. */
function distractorGlosses(peers: Peer[], correctGloss: string, seed: OptionSeed): Peer[] {
  const chosen = new Set([correctGloss]);
  const distractors: Peer[] = [];
  const stride = coprimeStride(seed.stride, peers.length);
  for (let step = 0; step < peers.length && distractors.length < DISTRACTOR_COUNT; step++) {
    const peer = peers[(seed.start + step * stride) % peers.length]!;
    if (chosen.has(peer.gloss)) continue;
    chosen.add(peer.gloss);
    distractors.push(peer);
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
  const seed = optionSeed(language, found.headword);
  const distractors = distractorGlosses(peersOf(vocabulary[language], found.band), correct, seed);
  if (distractors.length < DISTRACTOR_COUNT) return { reason: "too-few" };
  const correctIndex = seed.position % (DISTRACTOR_COUNT + 1);
  const options = distractors.map(distractor => distractor.gloss);
  options.splice(correctIndex, 0, correct);
  return { built: { options, correctIndex } };
}

/** The correct gloss plus three same-band distractor glosses, in a stable order; the correct one is identified by index.
 *  Both the distractors and the correct position are seeded by the language and headword. */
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

function isDueLearning(entry: BankWord | undefined, now: number): boolean {
  return entry?.status === "learning" && wordDue(entry, now);
}

function validateDueWord(payload: WordReviewPayload, deps: WordReviewProblemDeps): string[] | undefined {
  const entry = LearnerStore.load(deps.dataDirectory).bankWord(payload.language, payload.headword);
  if (!isDueLearning(entry, deps.now())) return [NOT_DUE];
  if (!wordReviewable(deps.vocabulary, payload)) return [NOT_REVIEWABLE];
  return undefined;
}

const CHOICES = [0, 1, 2, 3];

/** The submitted option index, or undefined unless it is an integer from 0 to 3. */
function submittedChoice(submission: unknown): number | undefined {
  const choice = isRecord(submission) ? submission.choice : undefined;
  return CHOICES.find(option => option === choice);
}

function hasRecording(submission: unknown): boolean {
  return isRecord(submission) && typeof submission.recording === "string" && submission.recording.trim() !== "";
}

function validateWordReviewSubmission(payload: WordReviewPayload, submission: unknown): string[] | undefined {
  if (payload.direction === "say-word") return hasRecording(submission) ? undefined : ["A recording is required."];
  return submittedChoice(submission) === undefined ? [CHOICE_REQUIRED] : undefined;
}

function readChoice(submission: unknown): number {
  const choice = submittedChoice(submission);
  if (choice === undefined) throw new Error(CHOICE_REQUIRED);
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

function verdictFields(verdict: Verdict): Pick<WordReviewObservation, "correct" | "result"> {
  return {
    ...(verdict.correct === undefined ? {} : { correct: verdict.correct }),
    ...(verdict.result === undefined ? {} : { result: verdict.result }),
  };
}

/** A word is rated once per attempt: never when known, not due (re-checked after any await), or already graded for this attempt. */
function shouldRate(entry: BankWord, deps: WordReviewProblemDeps, key: string, identity: string): boolean {
  if (entry.status === "known" || !wordDue(entry, deps.now())) return false;
  return !readReplayIdentities(deps.dataDirectory)[key]?.includes(identity);
}

/** The shared guard spoken review has: re-read the bank entry after any await, and never rate a word twice. */
function rateAndObserve(attempt: Attempt, verdict: Verdict, deps: WordReviewProblemDeps): WordReviewObservation {
  const { language, headword } = attempt.payload;
  const store = LearnerStore.load(deps.dataDirectory);
  const entry = store.bankWord(language, headword);
  if (!entry) throw new Error(NOT_DUE);
  const key = `${language} ${headword}`;
  const identity = submissionIdentity(attempt);
  if (!shouldRate(entry, deps, key, identity)) {
    return { ...verdictFields(verdict), review: { word: headword, rating: null, due: entry.schedule?.due ?? null } };
  }
  const updated = store.rateWord(language, headword, verdict.rating, deps.now());
  writeReplayIdentity(deps.dataDirectory, key, identity, updated.status === "known");
  return { ...verdictFields(verdict), review: { word: headword, rating: reviewRatingLabel(verdict.rating), due: updated.schedule!.due } };
}

function attemptOf(payload: WordReviewPayload, context: PluginProblemProcessingContext<unknown, unknown>): Attempt {
  return { problemId: context.problemId, payload, submission: context.submission };
}

function processMeaning(payload: WordReviewPayload, context: PluginProblemProcessingContext<unknown, unknown>, deps: WordReviewProblemDeps): WordReviewObservation {
  const options = wordReviewOptions(deps.vocabulary, payload.language, payload.headword);
  const correct = readChoice(context.submission) === options.correctIndex;
  return rateAndObserve(attemptOf(payload, context), { rating: correct ? Rating.Good : Rating.Again, correct }, deps);
}

async function processSayWord(payload: WordReviewPayload, context: PluginProblemProcessingContext<unknown, unknown>, deps: WordReviewProblemDeps): Promise<WordReviewObservation> {
  const judged = await deps.judge(payload.language).assess(readRecording(context.submission, deps.dataDirectory), payload.headword, payload.language, context.signal);
  const result = gradeReadAloud(payload.headword, payload.language, judged);
  if (result.status !== "ok") return { result, review: { word: payload.headword, rating: null, due: null } };
  return rateAndObserve(attemptOf(payload, context), { rating: ratingForSayWord(result), result }, deps);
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
