import { Rating } from "ts-fsrs";
import type { PluginProblemProcessingContext, PluginProblemTypeDefinition, PluginProblemValidationContext } from "learnharness-plugin-api";
import { readRecording } from "./audio-input.ts";
import type { PronunciationJudge } from "./judge-types.ts";
import { gradeReadAloud } from "./read-aloud-grade.ts";
import { isReviewDue, ratingForScore, reviewRatingLabel } from "./review-schedule.ts";
import type { ReviewStore } from "./review-store.ts";
import {
  readSpokenReviewPayload,
  spokenReviewProblemDefinition,
  type SpokenReviewObservation,
  type SpokenReviewPayload,
} from "./spoken-review-contract.ts";
import { heardWrong, scoreForReview } from "./weak-sounds.ts";

export type SpokenReviewProblemDeps = {
  store: ReviewStore;
  dataDirectory: string;
  judge: (language: SpokenReviewPayload["language"]) => PronunciationJudge;
  now: () => number;
};

const TEXT_MISMATCH = "The drill text does not match the stored weak item.";

function validateDueItem(payload: SpokenReviewPayload, deps: SpokenReviewProblemDeps): string[] | undefined {
  const item = deps.store.find(payload.language, payload.kind, payload.sound);
  if (!item) return ["That sound is not a stored weak item."];
  if (payload.text !== item.example) return [TEXT_MISMATCH];
  if (!isReviewDue(item.schedule, deps.now())) return ["That spoken review is not due yet."];
  return undefined;
}

function unavailableObservation(itemId: string, result: SpokenReviewObservation["result"]): SpokenReviewObservation {
  return { result, review: { itemId, score: null, rating: null, due: null } };
}

async function processSpokenReview(
  context: PluginProblemProcessingContext<unknown, unknown>,
  deps: SpokenReviewProblemDeps,
): Promise<SpokenReviewObservation> {
  const payload = readSpokenReviewPayload(context.input.payload);
  const item = deps.store.find(payload.language, payload.kind, payload.sound);
  if (!item) throw new Error("The spoken review is no longer stored.");
  if (payload.text !== item.example) throw new Error(TEXT_MISMATCH);
  const judged = await deps.judge(payload.language).assess(readRecording(context.submission, deps.dataDirectory), payload.text, payload.language, context.signal);
  const result = gradeReadAloud(payload.text, payload.language, judged);
  const score = scoreForReview(result, payload.kind, payload.sound);
  if (score === undefined) return unavailableObservation(item.id, result);
  // A resubmitted clip is graded again but never re-rated. Re-read after the judge so a
  // concurrent submission that already rated this item is seen, not the pre-await snapshot.
  const current = deps.store.find(payload.language, payload.kind, payload.sound);
  if (!current) throw new Error("The spoken review is no longer stored.");
  if (!isReviewDue(current.schedule, deps.now())) {
    return { result, review: { itemId: current.id, score, rating: null, due: current.schedule.due } };
  }
  const rating = heardWrong(result, payload.kind, payload.sound) ? Rating.Again : ratingForScore(score);
  const updated = deps.store.rate(current, rating, deps.now());
  return {
    result,
    review: { itemId: updated.id, score, rating: reviewRatingLabel(rating), due: updated.schedule.due },
  };
}

/** The practice problem type: a due weak-sound item, graded by the same judge as a read-aloud drill. */
export function createSpokenReviewProblem(deps: SpokenReviewProblemDeps): PluginProblemTypeDefinition {
  return {
    ...spokenReviewProblemDefinition,
    validateProblem(context: PluginProblemValidationContext<unknown>) {
      return validateDueItem(readSpokenReviewPayload(context.input.payload), deps);
    },
    processSubmission(context: PluginProblemProcessingContext<unknown, unknown>) {
      return processSpokenReview(context, deps);
    },
  };
}
