import type {
  PluginBackendContext,
  PluginQuestionAnswerValidationContext,
  PluginQuestionGradingContext,
  PluginQuestionTypeDefinition,
  PluginQuestionValidationContext,
} from "learnharness-plugin-api";
import { isRecord } from "./json-record.ts";
import type { CoachLocale } from "./judge-types.ts";
import { LearnerStore } from "./learner-store.ts";
import {
  PLACEMENT_BANDS,
  PLACEMENT_ITEM_COUNT,
  PLACEMENT_PASSING_CORRECT,
  PLACEMENT_RECORD_UNAVAILABLE,
  RESULT_VERSION,
  definition,
  type PlacementAnswer,
  type PlacementAnswerBand,
  type PlacementPayload,
  type PlacementResult,
} from "./placement-contract.ts";
import { PLACEMENT_MIN_CANDIDATES, placementCandidates, placementItems, type PlacementItem } from "./placement-items.ts";
import { normalizeTargetLanguage } from "./settings-store.ts";
import type { LanguageVocabulary, Vocabulary } from "./vocab-lookup.ts";

const SEED_PROBLEM = "The seed must be a whole number from 0 to 4294967295.";
const WORD_DATA_UNAVAILABLE = "The word data is unavailable.";

const isSeed = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 4294967295;

const isChoice = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3;

/** The payload's language; the teach schema already allows only en-US and zh-CN. */
function readLanguage(payload: unknown): CoachLocale | undefined {
  if (!isRecord(payload)) return undefined;
  return payload.language === "en-US" || payload.language === "zh-CN" ? payload.language : undefined;
}

/** One answered band's shape: a band number and exactly 8 whole choices from 0 to 3. */
function answeredBandProblem(band: unknown): string | undefined {
  if (!isRecord(band) || !Number.isInteger(band.band) || !Array.isArray(band.chosen)) {
    return "Each answered band needs a band number and 8 choices.";
  }
  if (band.chosen.length !== PLACEMENT_ITEM_COUNT) {
    return `Band ${band.band} needs ${PLACEMENT_ITEM_COUNT} choices, got ${band.chosen.length}.`;
  }
  if (!band.chosen.every(isChoice)) {
    return `Each choice of band ${band.band} must be a whole number from 0 to 3.`;
  }
  return undefined;
}

/** Structural answer checks a malformed run is named with before the run rules look at the scores. */
function answerProblems(answer: unknown): string[] | undefined {
  if (!isRecord(answer) || !isSeed(answer.seed)) return [SEED_PROBLEM];
  if (!Array.isArray(answer.bands) || answer.bands.length === 0) return ["At least one answered band is required."];
  for (const band of answer.bands) {
    const problem = answeredBandProblem(band);
    if (problem) return [problem];
  }
  return undefined;
}

/** The regenerated items' correct count for each answered band; undefined when the word data cannot supply them. */
function bandScores(answer: PlacementAnswer, language: CoachLocale, vocabulary: Vocabulary): number[] | undefined {
  const words = vocabulary[language];
  if (words.status !== "ready") return undefined;
  const scores = answer.bands.map(band => {
    const items = placementItems(words, language, band.band, answer.seed);
    return { items, correct: items.reduce((sum, item, index) => sum + (band.chosen[index] === item.correct ? 1 : 0), 0) };
  });
  return scores.every(score => score.items.length === PLACEMENT_ITEM_COUNT) ? scores.map(score => score.correct) : undefined;
}

const passedBand = (correct: number): boolean => correct >= PLACEMENT_PASSING_CORRECT;

/** The run rules: bands run 1, 2, 3 without gaps, only a band under 6 of 8 ends the run, and only the top band may pass and end it. */
function runProblems(bands: PlacementAnswerBand[], scores: number[], language: CoachLocale): string[] | undefined {
  const bandCount = PLACEMENT_BANDS[language];
  for (let index = 0; index < bands.length; index++) {
    if (bands[index]!.band !== index + 1) {
      return [`Bands must run 1, 2, 3 without gaps: expected band ${index + 1}, got band ${bands[index]!.band}.`];
    }
  }
  const last = bands.length - 1;
  for (let index = 0; index < last; index++) {
    if (!passedBand(scores[index]!)) {
      return [`Band ${bands[index]!.band} scored ${scores[index]} of ${PLACEMENT_ITEM_COUNT}, so the run must end there.`];
    }
  }
  const topBand = bands[last]!.band === bandCount;
  if (passedBand(scores[last]!) && !topBand) {
    return [`Band ${bands[last]!.band} passed with ${scores[last]} of ${PLACEMENT_ITEM_COUNT}, so band ${bands[last]!.band + 1} must follow.`];
  }
  return undefined;
}

/** Every band must hold 8 items plus 3 distractors after the duplicate-gloss rule, or the language cannot be placed. */
function bandCapacityProblems(words: Extract<LanguageVocabulary, { status: "ready" }>, language: CoachLocale): string[] | undefined {
  const problems: string[] = [];
  for (let band = 1; band <= PLACEMENT_BANDS[language]; band++) {
    const candidates = placementCandidates(words, language, band).length;
    if (candidates < PLACEMENT_MIN_CANDIDATES) {
      problems.push(`Band ${band} has ${candidates} placeable words; ${PLACEMENT_MIN_CANDIDATES} are needed (8 items plus 3 distractors).`);
    }
  }
  return problems.length > 0 ? problems : undefined;
}

function validatePlacementQuestion(payload: unknown, vocabulary: Vocabulary): string[] | undefined {
  const language = readLanguage(payload);
  if (!language) return ["payload.language must be en-US or zh-CN."];
  const words = vocabulary[language];
  if (words.status !== "ready") return [WORD_DATA_UNAVAILABLE];
  return bandCapacityProblems(words, language);
}

/** An answered band must be one of the language's bands; an out-of-range band is named instead of scored. */
function bandRangeProblem(bands: PlacementAnswerBand[], language: CoachLocale): string | undefined {
  const bandCount = PLACEMENT_BANDS[language];
  for (const band of bands) {
    if (band.band < 1 || band.band > bandCount) {
      return `Band ${band.band} is not a band of ${language}; the bands run 1 to ${bandCount}.`;
    }
  }
  return undefined;
}

/** Pure regeneration of the run: no store access, only the seed, the word data and the run rules. */
function validatePlacementAnswer(answer: unknown, payload: unknown, vocabulary: Vocabulary): string[] | undefined {
  const language = readLanguage(payload);
  if (!language) return ["payload.language must be en-US or zh-CN."];
  const shape = answerProblems(answer);
  if (shape) return shape;
  const placed = answer as PlacementAnswer;
  const bandCount = PLACEMENT_BANDS[language];
  if (placed.bands.length > bandCount) return [`A run has at most ${bandCount} bands for ${language}, got ${placed.bands.length}.`];
  const range = bandRangeProblem(placed.bands, language);
  if (range) return [range];
  const scores = bandScores(placed, language, vocabulary);
  if (!scores) return [WORD_DATA_UNAVAILABLE];
  return runProblems(placed.bands, scores, language);
}

type GradedBand = { band: number; correct: number; total: number; correctHeadwords: string[] };

function gradedBand(answered: PlacementAnswerBand, language: CoachLocale, seed: number, vocabulary: Vocabulary): GradedBand {
  const items: PlacementItem[] = placementItems(vocabulary[language], language, answered.band, seed);
  const correctHeadwords = items.filter((item, index) => answered.chosen[index] === item.correct).map(item => item.headword);
  return { band: answered.band, correct: correctHeadwords.length, total: items.length, correctHeadwords };
}

function gradePlacementAnswer(
  payload: PlacementPayload,
  answer: PlacementAnswer,
  vocabulary: Vocabulary,
  dataDirectory: string,
): PlacementResult {
  const problems = validatePlacementAnswer(answer, payload, vocabulary);
  if (problems) return { status: "unavailable", reason: problems.join(" ") };
  const language = payload.language;
  const bands = answer.bands.map(answered => gradedBand(answered, language, answer.seed, vocabulary));
  const working = bands.find(band => !passedBand(band.correct)) ?? bands[bands.length - 1]!;
  try {
    const added = LearnerStore.load(dataDirectory).applyPlacement(language, working.band, working.correctHeadwords);
    return {
      status: "ok",
      version: RESULT_VERSION,
      workingLevel: working.band,
      bands: bands.map(({ band, correct, total }) => ({ band, correct, total })),
      knownAdded: added.length,
    };
  } catch {
    return { status: "unavailable", reason: PLACEMENT_RECORD_UNAVAILABLE };
  }
}

/** The registered placement check: `validateQuestion` checks the word data, `validateAnswer` the run rules,
 *  and `gradeAnswer` records the working level and the correct items of the working band. */
export function placementQuestionType(vocabulary: Vocabulary, dataDirectory: string): PluginQuestionTypeDefinition {
  return {
    ...definition,
    validateQuestion: (context: PluginQuestionValidationContext<unknown>) => validatePlacementQuestion(context.input.payload, vocabulary),
    validateAnswer: (context: PluginQuestionAnswerValidationContext<unknown, unknown>) =>
      validatePlacementAnswer(context.answer, context.input.payload, vocabulary),
    gradeAnswer: (gradingContext: PluginQuestionGradingContext<unknown, unknown>) => {
      gradingContext.signal.throwIfAborted();
      const context = gradingContext as unknown as PluginQuestionGradingContext<PlacementPayload, PlacementAnswer>;
      return gradePlacementAnswer(context.input.payload, context.answer, vocabulary, dataDirectory);
    },
  };
}

/** One band's items for the question view, generated from the word data on demand. */
export function placementHandlers(ctx: PluginBackendContext, vocabulary: Vocabulary, assertActive: () => void): (() => void)[] {
  return [
    ctx.handle("placement-band", input => {
      assertActive();
      const record = isRecord(input) ? input : {};
      const language = normalizeTargetLanguage(record.language);
      const bandCount = PLACEMENT_BANDS[language];
      const band = record.band;
      if (typeof band !== "number" || !Number.isInteger(band) || band < 1 || band > bandCount) {
        throw new Error(`The band must be 1 to ${bandCount} for ${language}.`);
      }
      const seed = record.seed;
      if (!isSeed(seed)) throw new Error(SEED_PROBLEM);
      const words = vocabulary[language];
      if (words.status !== "ready") throw new Error(WORD_DATA_UNAVAILABLE);
      return { items: placementItems(words, language, band, seed) };
    }),
  ];
}
