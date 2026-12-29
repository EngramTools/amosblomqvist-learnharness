import type { PluginProblemTypeDefinition } from "learnharness-plugin-api";
import type { CoachLocale } from "./judge-types.ts";
import { isRecord } from "./json-record.ts";
import type { ReadAloudResult } from "./read-aloud-contract.ts";
import type { ReviewKind } from "./weak-sounds.ts";

export const PROBLEM_TYPE_ID = "spoken-review";

export type SpokenReviewPayload = {
  language: CoachLocale;
  kind: ReviewKind;
  sound: string;
  text: string;
};

export type SpokenReviewObservation = {
  result: ReadAloudResult;
  review: {
    itemId: string;
    score: number | null;
    rating: "Again" | "Good" | "Easy" | null;
    due: number | null;
  };
};

/** Read a validated problem payload without trusting the host's schema result. */
export function readSpokenReviewPayload(value: unknown): SpokenReviewPayload {
  if (!isRecord(value)) throw new Error("The spoken review payload is unavailable.");
  const { language, kind, sound, text } = value;
  if (language !== "en-US" && language !== "zh-CN") throw new Error("The spoken review language is invalid.");
  if (kind !== "phoneme" && kind !== "syllable") throw new Error("The spoken review kind is invalid.");
  if (typeof sound !== "string" || !sound.trim()) throw new Error("The spoken review sound is invalid.");
  if (typeof text !== "string" || !text.trim()) throw new Error("The spoken review text is invalid.");
  // Models emit decomposed accents ("ni" + combining caron); the ledger stores composed pinyin.
  return { language, kind, sound: sound.normalize("NFC"), text: text.normalize("NFC") };
}

/** Validate a saved processing observation on the frontend boundary. */
export function readSpokenReviewObservation(value: unknown): SpokenReviewObservation | undefined {
  if (!isRecord(value) || !isRecord(value.result) || !isRecord(value.review)) return undefined;
  const review = value.review;
  if (typeof review.itemId !== "string") return undefined;
  if (review.score !== null && typeof review.score !== "number") return undefined;
  if (review.rating !== null && review.rating !== "Again" && review.rating !== "Good" && review.rating !== "Easy") return undefined;
  if (review.due !== null && typeof review.due !== "number") return undefined;
  const result = value.result;
  if (result.status === "ok" && Array.isArray(result.words)) return value as unknown as SpokenReviewObservation;
  if (result.status === "unavailable" && typeof result.reason === "string") return value as unknown as SpokenReviewObservation;
  return undefined;
}

export const spokenReviewProblemDefinition = {
  id: PROBLEM_TYPE_ID,
  label: "Spoken review drill",
  contractVersion: 1,
  tool: {
    toolName: "spoken_review",
    description: "Pose a due spoken review from spoken_review_queue. Use its exact language, kind, sound and text, and commit a Markdown modelSolution naming the target sound and word. The learner records the word; processing grades it and advances that weak item's FSRS schedule. Do not invent due items.",
  },
  problemSchema: {
    type: "object",
    properties: {
      language: { type: "string", enum: ["en-US", "zh-CN"], description: "The item's stored target language." },
      kind: { type: "string", enum: ["phoneme", "syllable"], description: "Whether the weak unit is an English phoneme or a Mandarin syllable." },
      sound: { type: "string", pattern: "\\S", description: "The exact IPA phoneme or pinyin syllable from the due item." },
      text: { type: "string", pattern: "\\S", description: "The exact drill word from the due item." },
    },
    required: ["language", "kind", "sound", "text"],
    additionalProperties: false,
  },
  submissionSchema: {
    type: "object",
    properties: {
      recording: {
        type: "string",
        pattern: "\\S",
        description: "A reference to the learner's saved recording (clip:<hash>), filled in by the recorder.",
      },
    },
    required: ["recording"],
    additionalProperties: false,
  },
} satisfies PluginProblemTypeDefinition;

export const spokenReviewInstructions = [
  "This plugin schedules spoken pronunciation reviews from the learner's weak sounds and syllables.",
  "When pronunciation review is due, call spoken_review_queue before posing. If it returns items, pose ONE with the spoken_review tool using that item's exact language, kind, sound and text, mode recall, and a modelSolution naming the target sound and its example word.",
  "Do not invent a due item or reuse an item the queue did not return. The learner records the word; processing reports per-sound results and updates the item's FSRS schedule. Use read_aloud for new teaching drills, not for scheduled reviews.",
].join(" ");
