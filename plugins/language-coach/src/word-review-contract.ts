import type { PluginProblemTypeDefinition } from "learnharness-plugin-api";
import type { CoachLocale } from "./judge-types.ts";
import { isRecord } from "./json-record.ts";
import type { ReadAloudResult } from "./read-aloud-contract.ts";

export const PROBLEM_TYPE_ID = "word-review";

export const WORD_REVIEW_DIRECTIONS = ["read-meaning", "hear-meaning", "say-word"] as const;
export type WordReviewDirection = (typeof WORD_REVIEW_DIRECTIONS)[number];

export type WordReviewPayload = {
  language: CoachLocale;
  headword: string;
  direction: WordReviewDirection;
};

/** The learner's submission: a chosen meaning option, or a recorded clip for say-word. */
export type WordReviewSubmission = { choice?: number; recording?: string };

export type WordReviewObservation = {
  /** Meaning directions: whether the submitted choice was the correct gloss. */
  correct?: boolean;
  /** `say-word`: the graded recording result. */
  result?: ReadAloudResult;
  review: {
    word: string;
    rating: "Again" | "Good" | "Easy" | null;
    due: number | null;
  };
};

/** Read a validated problem payload without trusting the host's schema result. */
export function readWordReviewPayload(value: unknown): WordReviewPayload {
  if (!isRecord(value)) throw new Error("The word review payload is unavailable.");
  const { language, headword, direction } = value;
  if (language !== "en-US" && language !== "zh-CN") throw new Error("The word review language is invalid.");
  if (typeof headword !== "string" || !headword.trim()) throw new Error("The word review headword is invalid.");
  if (direction !== "read-meaning" && direction !== "hear-meaning" && direction !== "say-word") throw new Error("The word review direction is invalid.");
  return { language, headword: headword.normalize("NFC"), direction };
}

function readResult(value: unknown): ReadAloudResult | undefined {
  if (!isRecord(value)) return undefined;
  if (value.status === "ok" && Array.isArray(value.words)) return value as unknown as ReadAloudResult;
  if (value.status === "unavailable" && typeof value.reason === "string") return value as unknown as ReadAloudResult;
  return undefined;
}

/** Validate a saved processing observation on the frontend boundary. */
export function readWordReviewObservation(value: unknown): WordReviewObservation | undefined {
  if (!isRecord(value) || !isRecord(value.review)) return undefined;
  const review = value.review;
  if (typeof review.word !== "string") return undefined;
  if (review.rating !== null && review.rating !== "Again" && review.rating !== "Good" && review.rating !== "Easy") return undefined;
  if (review.due !== null && typeof review.due !== "number") return undefined;
  if (value.correct !== undefined && typeof value.correct !== "boolean") return undefined;
  if (value.result !== undefined && readResult(value.result) === undefined) return undefined;
  return value as unknown as WordReviewObservation;
}

export const wordReviewProblemDefinition = {
  id: PROBLEM_TYPE_ID,
  label: "Word review drill",
  contractVersion: 1,
  tool: {
    toolName: "word_review",
    description: "Pose a due word review from word_review_queue. Use its exact language, headword and direction, and commit a Markdown modelSolution naming the word and its meaning. The learner answers a meaning question or records the word; processing grades it and advances that word's FSRS schedule. Do not invent due words.",
  },
  problemSchema: {
    type: "object",
    properties: {
      language: { type: "string", enum: ["en-US", "zh-CN"], description: "The word's stored target language." },
      headword: { type: "string", pattern: "\\S", description: "The exact banked headword from the due word." },
      direction: { type: "string", enum: ["read-meaning", "hear-meaning", "say-word"], description: "The direction the queue chose for this word." },
    },
    required: ["language", "headword", "direction"],
    additionalProperties: false,
  },
  submissionSchema: {
    type: "object",
    properties: {
      choice: { type: "integer", minimum: 0, maximum: 3, description: "The selected meaning option, 0 to 3, for read-meaning and hear-meaning." },
      recording: { type: "string", pattern: "\\S", description: "The learner's recorded clip, base64-encoded 16 kHz mono PCM WAV, for say-word." },
    },
    additionalProperties: false,
  },
} satisfies PluginProblemTypeDefinition;

export const wordReviewInstructions = [
  "This plugin schedules vocabulary reviews from the learner's word bank.",
  "When word review is due, call word_review_queue before posing. If it returns words, pose ONE with the word_review tool using that word's exact language, headword and direction, mode recall, and a modelSolution naming the word and its meaning.",
  "After each result, call word_review_queue again and pose the next word it returns, until the queue returns no words. A word whose pose is rejected for having no review options is skipped; take another word from the queue.",
  "Do not invent a due word or reuse a word the queue did not return. The learner answers or records; processing reports the result and updates the word's FSRS schedule. A word scheduled 21 or more days out becomes known.",
].join(" ");
