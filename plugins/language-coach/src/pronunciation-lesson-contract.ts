import type { PluginQuestionTypeDefinition } from "learnharness-plugin-api";
import type { CoachLocale } from "./judge-types.ts";
import { isPronunciationContrast, type PronunciationContrast } from "./pronunciation-contrasts.ts";

export const QUESTION_TYPE_ID = "pronunciation-lesson";
export const CONTRACT_VERSION = 1;
/** Backend operation that builds the pairs; keeps CMUdict and pinyin-pro out of the browser bundle. */
export const LESSON_PAIRS_OPERATION = "get-lesson-pairs";

export type PronunciationLessonPayload = {
  language: CoachLocale;
  contrast: PronunciationContrast;
};

export type PronunciationLessonAnswer = { done: true };

const EN_CONTRASTS = ["th-s", "dh-d", "l-r", "v-w", "vowel-length", "final-t-d"] as const;
const ZH_CONTRASTS = ["tone-1-2", "tone-2-3", "tone-3-4", "tone-4-neutral"] as const;

export const pronunciationLessonInstructions = [
  "You can present a pronunciation lesson card with the pronunciation_lesson tool when the learner should hear and discriminate a sound or tone contrast, then drill minimal pairs from the card.",
  "Put the target language in payload.language (en-US or zh-CN) and the contrast in payload.contrast. The plugin generates minimal or tone pairs from its bundled dictionaries — never invent or list pairs yourself.",
  "For Mandarin-L1 English learners, common en-US contrasts are th-s (θ/s), dh-d (ð/d), l-r, v-w, vowel-length (ɪ/i), and final-t-d (word-final /t/ versus /d/).",
  "For English-L1 Mandarin learners, common zh-CN contrasts are tone-1-2, tone-2-3, tone-3-4, and tone-4-neutral (tone 4 versus the neutral tone).",
  "Each pair on the card has reference play buttons and a drill-this action that opens a read-aloud practice surface for that word. Pose a full read_aloud drill when the learner should record and be scored on a longer phrase.",
].join(" ");

export const definition = {
  id: QUESTION_TYPE_ID,
  label: "Pronunciation lesson",
  contractVersion: CONTRACT_VERSION,
  showThinking: false,
  questionSchema: {
    type: "object",
    properties: {
      language: {
        type: "string",
        enum: ["en-US", "zh-CN"],
        description: "The language whose pronunciation is taught.",
      },
      contrast: {
        type: "string",
        enum: [...EN_CONTRASTS, ...ZH_CONTRASTS],
        description: "Which sound or tone contrast the lesson targets.",
      },
    },
    required: ["language", "contrast"],
    additionalProperties: false,
  },
  answerSchema: {
    type: "object",
    properties: {
      done: { const: true, description: "The learner finished reviewing the lesson card." },
    },
    required: ["done"],
    additionalProperties: false,
  },
  teach: {
    toolName: "pronunciation_lesson",
    description:
      "Present a pronunciation lesson for one target contrast: payload.language (en-US or zh-CN) and payload.contrast. Use it, not a quiz, when a step teaches one of these contrasts. The card shows IPA or pinyin, reference audio, and dictionary minimal or tone pairs the learner can play and drill.",
  },
  validateQuestion: ({ input }) => {
    const payload = input.payload as PronunciationLessonPayload;
    if (!isPronunciationContrast(payload.language, payload.contrast)) {
      return [`Contrast ${payload.contrast} does not match language ${payload.language}.`];
    }
    return undefined;
  },
} satisfies PluginQuestionTypeDefinition;