import type { PluginQuestionTypeDefinition } from "learnharness-plugin-api";
import type { CoachLocale } from "./judge-types.ts";

export const QUESTION_TYPE_ID = "placement-check";
export const RESULT_VERSION = 1;
/** Meaning items per band, and the three same-band distractors each item carries. */
export const PLACEMENT_ITEM_COUNT = 8;
export const PLACEMENT_DISTRACTOR_COUNT = 3;
/** A band passes when at least this many of its 8 items are answered correctly. */
export const PLACEMENT_PASSING_CORRECT = 6;
/** The bands the check runs through: HSK 1-6 for zh-CN (HSK 7-9 is never used) and CEFR-J A1-B2 for en-US.
 *  Mirrors `BAND_COUNT` in learner-store.ts, kept here so the renderer needs no Node-only module. */
export const PLACEMENT_BANDS = { "en-US": 4, "zh-CN": 6 } as const satisfies Record<CoachLocale, number>;
/** The store failed while saving the placement; the run was graded but nothing was recorded. */
export const PLACEMENT_RECORD_UNAVAILABLE = "The learner record could not be saved.";

export type PlacementPayload = {
  /** The language to place the learner in: `en-US` or `zh-CN`. The plugin builds every item from its word data. */
  language: CoachLocale;
};

export type PlacementAnswerBand = {
  /** The band number, starting at 1 and running without gaps. */
  band: number;
  /** One answer per item of the band, in item order: a whole number from 0 to 3. */
  chosen: number[];
};

export type PlacementAnswer = {
  /** The run's seed, generated once by the question view; grading regenerates the items from it. */
  seed: number;
  /** The answered bands, band 1 first; the run ends at the first band under 6 of 8. */
  bands: PlacementAnswerBand[];
};

export type PlacementResult =
  | {
    status: "ok";
    version: typeof RESULT_VERSION;
    /** The first band under 6 of 8, or the top band when every band passed. */
    workingLevel: number;
    /** Each answered band's correct count out of 8. */
    bands: Array<{ band: number; correct: number; total: number }>;
    /** How many headwords the run newly banked as `known`. */
    knownAdded: number;
  }
  | { status: "unavailable"; reason: string };

export const placementInstructions = [
  "You can pose the placement check with the placement_check tool. Pose it once when learner_profile shows no working level, and again only when the learner asks to retake it.",
  "Send only payload.language (en-US or zh-CN): the plugin builds every meaning item from its own word data, ends the run at the first band the learner does not pass, and records the working level and the known words itself.",
].join(" ");

export const definition = {
  id: QUESTION_TYPE_ID,
  label: "Placement check",
  contractVersion: RESULT_VERSION,
  showThinking: false,
  questionSchema: {
    type: "object",
    properties: {
      language: {
        type: "string",
        enum: ["en-US", "zh-CN"],
        description: "The language to place the learner in.",
      },
    },
    required: ["language"],
    additionalProperties: false,
  },
  answerSchema: {
    type: "object",
    properties: {
      seed: {
        type: "integer",
        minimum: 0,
        maximum: 4294967295,
        description: "The run's seed, generated once by the question view.",
      },
      bands: {
        type: "array",
        minItems: 1,
        maxItems: 6,
        description: "The answered bands, band 1 first; the run ends at the first band under 6 of 8.",
        items: {
          type: "object",
          properties: {
            band: { type: "integer", minimum: 1, maximum: 6, description: "The band number." },
            chosen: {
              type: "array",
              items: { type: "integer", minimum: 0, maximum: 3 },
              minItems: PLACEMENT_ITEM_COUNT,
              maxItems: PLACEMENT_ITEM_COUNT,
              description: "One answer per item, in item order.",
            },
          },
          required: ["band", "chosen"],
          additionalProperties: false,
        },
      },
    },
    required: ["seed", "bands"],
    additionalProperties: false,
  },
  teach: {
    toolName: "placement_check",
    description:
      "Pose the placement check: payload.language (en-US or zh-CN) only. The plugin builds the 8 meaning items per band from its own word data, runs the learner band by band until they miss, and records the working level and the newly known words.",
  },
} satisfies PluginQuestionTypeDefinition;
