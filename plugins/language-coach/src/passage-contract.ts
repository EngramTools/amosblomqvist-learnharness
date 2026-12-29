import type { PluginQuestionTypeDefinition } from "learnharness-plugin-api";
import type { CoachLocale } from "./judge-types.ts";
import type { LevelOption } from "./learner-store.ts";

export const QUESTION_TYPE_ID = "graded-passage";
export const RESULT_VERSION = 1;
export const PASSAGE_MODES = ["read-first", "listen-first"] as const;
/** The store failed while saving the graded passage; the learner's answer is still graded. */
export const PASSAGE_RECORD_UNAVAILABLE = "The learner record could not be saved.";

export type PassageMode = (typeof PASSAGE_MODES)[number];

export type PassageQuestion = {
  /** The comprehension question the learner answers about the passage. */
  question: string;
  /** Exactly four answer options. */
  options: string[];
  /** The index of the correct option, 0 to 3. */
  correctIndex: number;
};

export type PassagePayload = {
  /** The language the passage is written in: `en-US` or `zh-CN`. */
  language: CoachLocale;
  /** The passage text. */
  text: string;
  /** The 3 to 5 new words the passage teaches, as they appear in the text. */
  plannedWords: string[];
  /** 0 to 4 proper names that appear in the text and count as known tokens. */
  names: string[];
  /** Exactly three comprehension questions with four options each. */
  questions: PassageQuestion[];
  /** How the passage is consumed; read-first shows the text at once, listen-first plays it first. */
  mode: PassageMode;
};

export type PassageAnswer = {
  /** One answer per question, in question order: a whole number from 0 to 3. */
  choices: number[];
};

export type PassageResult =
  | {
    status: "ok";
    version: typeof RESULT_VERSION;
    /** Correct answers divided by 3: 0, 1/3, 2/3 or 1. */
    score: number;
    /** Whether each question was answered correctly, in question order. */
    correct: boolean[];
    /** The headword of each planned word (an inflected surface maps back). */
    plannedWords: string[];
  }
  | { status: "unavailable"; reason: string };

export const passageInstructions = [
  "You can pose a graded reading passage with the graded_passage tool. Call learner_profile first, then write a short passage from the learner's interests at their working level.",
  "Plan 3 to 5 new words that the word list places at or above the learner's level, and use each planned word at least twice in the text. The passage must be 120 to 200 words (en-US) or 100 to 200 Han characters (zh-CN), with at least 95% of its tokens known to the learner; declared names and numbers count as known.",
  "Use the mode that learner_profile reports as nextPassageMode and ask for nothing else: the plugin schedules it and rejects any other mode.",
  "Add exactly three comprehension questions, each with four options, asking about essential information and important points of the passage. When graded_passage rejects a passage, correct the listed offenders and call it again.",
].join(" ");

export const definition = {
  id: QUESTION_TYPE_ID,
  label: "Graded passage",
  contractVersion: RESULT_VERSION,
  showThinking: false,
  questionSchema: {
    type: "object",
    properties: {
      language: {
        type: "string",
        enum: ["en-US", "zh-CN"],
        description: "The language the passage is written in.",
      },
      text: {
        type: "string",
        pattern: "\\S",
        description: "The passage text.",
      },
      plannedWords: {
        type: "array",
        items: { type: "string" },
        minItems: 3,
        maxItems: 5,
        description: "The 3 to 5 new words the passage teaches.",
      },
      names: {
        type: "array",
        items: { type: "string" },
        maxItems: 4,
        description: "Proper names that appear in the text; each occurrence counts as a known token.",
      },
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            question: { type: "string", pattern: "\\S" },
            options: { type: "array", items: { type: "string" }, minItems: 4, maxItems: 4 },
            correctIndex: { type: "integer", minimum: 0, maximum: 3 },
          },
          required: ["question", "options", "correctIndex"],
          additionalProperties: false,
        },
        minItems: 3,
        maxItems: 3,
      },
      mode: {
        type: "string",
        enum: [...PASSAGE_MODES],
        description: "How the learner consumes the passage.",
      },
    },
    required: ["language", "text", "plannedWords", "names", "questions", "mode"],
    additionalProperties: false,
  },
  answerSchema: {
    type: "object",
    properties: {
      choices: {
        type: "array",
        items: { type: "integer", minimum: 0, maximum: 3 },
        minItems: 3,
        maxItems: 3,
        description: "One answer per question, in question order.",
      },
    },
    required: ["choices"],
    additionalProperties: false,
  },
  teach: {
    toolName: "graded_passage",
    description:
      "Pose a graded reading passage at the learner's level: payload.language, payload.text (120 to 200 words en-US, or 100 to 200 Han characters zh-CN), 3 to 5 payload.plannedWords used at least twice each, up to 4 payload.names, exactly three comprehension payload.questions with four options each, and payload.mode set to the nextPassageMode that learner_profile reports. The checker reports every problem to fix.",
  },
} satisfies PluginQuestionTypeDefinition;

/** The start-passage reply when the target language has no working level: the choices to offer instead of a passage. */
export type NeedsLevel = { needsLevel: { locale: CoachLocale; levelOptions: LevelOption[] } };
