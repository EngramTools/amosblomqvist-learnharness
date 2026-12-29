import type {
  PluginQuestionAnswerValidationContext,
  PluginQuestionGradingContext,
  PluginQuestionTypeDefinition,
  PluginQuestionValidationContext,
} from "learnharness-plugin-api";
import { isRecord } from "./json-record.ts";
import type { CoachLocale } from "./judge-types.ts";
import { LearnerStore, LEARNER_PROFILE_UNREADABLE } from "./learner-store.ts";
import { checkPassage, type PassageSegmenter } from "./passage-coverage.ts";
import {
  definition as passageDefinition,
  PASSAGE_MODES,
  PASSAGE_RECORD_UNAVAILABLE,
  RESULT_VERSION,
  type PassageAnswer,
  type PassageMode,
  type PassagePayload,
  type PassageResult,
} from "./passage-contract.ts";
import { nextPassageMode } from "./passage-mode.ts";
import { lookupWord, type LanguageVocabulary, type Vocabulary } from "./vocab-lookup.ts";

/** The backend options the passage question type reads; the rest of the backend options are irrelevant to it. */
export type PassageQuestionOptions = { segmenter?: PassageSegmenter; now?: () => number };

/** The scheduled mode: listen-first cannot play without an Azure Speech key and region, so it falls back to read-first. */
export function scheduledPassageMode(store: LearnerStore, locale: CoachLocale, canListen: boolean): PassageMode {
  return canListen ? nextPassageMode(store.passages(locale)) : "read-first";
}

const PASSAGE_NO_LEVEL = "The learner has no working level yet. Ask the learner for their level, and tell them to set it in Language coach settings or in Read or listen.";
const WORD_DATA_UNAVAILABLE = "The word data is unavailable.";

/** The declared names: a list of 0 to 4 non-blank strings (a blank name would match everywhere in the text). */
function declaredNamesProblems(names: unknown): string[] {
  if (!Array.isArray(names) || !names.every((name): name is string => typeof name === "string")) return ["Names must be a list of up to 4 names."];
  if (names.length > 4) return [`Plan 0 to 4 names, got ${names.length}.`];
  if (names.some(name => !name.trim())) return ["Declared names must not be blank."];
  return [];
}

/** 4 options, each text. */
function optionsProblems(options: unknown): string[] {
  if (!Array.isArray(options) || options.length !== 4) return [`Each question needs 4 options, got ${Array.isArray(options) ? options.length : 0}.`];
  return options.every(option => typeof option === "string") ? [] : ["Each option must be text."];
}

const isAnswerIndex = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3;

/** One comprehension question: text, 4 text options and a correctIndex from 0 to 3. */
function questionProblems(question: unknown): string[] {
  if (!isRecord(question) || typeof question.question !== "string" || !question.question.trim()) return ["Each question must have text."];
  const index = isAnswerIndex(question.correctIndex) ? [] : ["Each correctIndex must be a whole number from 0 to 3."];
  return [...optionsProblems(question.options), ...index];
}

/** Exactly three questions, each checked on its own. */
function questionsProblems(questions: unknown): string[] {
  if (!Array.isArray(questions)) return ["Three questions are required."];
  const count = questions.length !== 3 ? [`Three questions are required, got ${questions.length}.`] : [];
  return [...count, ...questions.flatMap(questionProblems)];
}

/** Structural payload checks that a malformed passage names before the checker looks at the text. */
function passagePayloadProblems(payload: unknown): string[] {
  if (!isRecord(payload)) return ["The passage payload must be an object."];
  const problems: string[] = [];
  if (payload.language !== "en-US" && payload.language !== "zh-CN") problems.push("The language must be en-US or zh-CN.");
  if (typeof payload.text !== "string" || !payload.text.trim()) problems.push("The passage text must not be empty.");
  const planned = payload.plannedWords;
  if (!Array.isArray(planned) || !planned.every(word => typeof word === "string")) problems.push("Planned words must be a list of words.");
  problems.push(...declaredNamesProblems(payload.names));
  problems.push(...questionsProblems(payload.questions));
  if (!PASSAGE_MODES.includes(payload.mode as PassageMode)) problems.push("The passage mode must be read-first or listen-first.");
  return problems;
}

/** Every list word below the working band, plus the bank's known words, minus the bank's learning words. */
function knownHeadwords(language: LanguageVocabulary, workingLevel: number, store: LearnerStore, locale: CoachLocale): Set<string> {
  const known = new Set<string>();
  if (language.status === "ready") {
    for (const [headword, data] of language.words) {
      if (data.band < workingLevel) known.add(headword);
    }
  }
  for (const word of store.knownWords(locale)) known.add(word);
  for (const word of store.learningWords(locale)) known.delete(word);
  return known;
}

export type PassageValidation = {
  vocabulary: Vocabulary;
  dataDirectory: string;
  canListen: boolean;
  segmenter?: PassageSegmenter;
};

export function validatePassageQuestion(payload: unknown, validation: PassageValidation): string[] | undefined {
  const { vocabulary, dataDirectory, canListen, segmenter } = validation;
  const shapeProblems = passagePayloadProblems(payload);
  if (shapeProblems.length > 0) return shapeProblems;
  const record = payload as PassagePayload;
  const locale = record.language;
  let store: LearnerStore;
  try {
    store = LearnerStore.load(dataDirectory);
  } catch {
    return [LEARNER_PROFILE_UNREADABLE];
  }
  const scheduled = scheduledPassageMode(store, locale, canListen);
  if (record.mode !== scheduled) return [`The next passage must be ${scheduled} (scheduled by the plugin).`];
  const workingLevel = store.read(locale).workingLevel;
  if (workingLevel === null) return [PASSAGE_NO_LEVEL];
  const language = vocabulary[locale];
  if (language.status !== "ready") return [WORD_DATA_UNAVAILABLE];
  const result = checkPassage({
    locale,
    text: record.text,
    plannedWords: record.plannedWords,
    names: record.names,
    known: knownHeadwords(language, workingLevel, store, locale),
    lookup: surface => lookupWord(vocabulary, locale, surface),
    workingLevel,
    segmenter,
  });
  return result.accepted ? undefined : result.problems;
}

export function validatePassageAnswer(answer: unknown): string[] | undefined {
  if (!isRecord(answer) || !Array.isArray(answer.choices)) return ["3 choices from 0 to 3 are required."];
  const choices = answer.choices;
  if (choices.length !== 3) return [`3 choices are required, got ${choices.length}.`];
  if (!choices.every(isAnswerIndex)) return ["Each choice must be a whole number from 0 to 3."];
  return undefined;
}

export function gradePassageAnswer(
  payload: PassagePayload,
  answer: PassageAnswer,
  vocabulary: Vocabulary,
  dataDirectory: string,
  now: () => number,
): PassageResult {
  const locale = payload.language;
  const headwords = payload.plannedWords.map(surface => {
    const entry = lookupWord(vocabulary, locale, surface);
    return entry.status === "found" ? entry.headword : surface;
  });
  const correct = payload.questions.map((question, index) => answer.choices[index] === question.correctIndex);
  const score = correct.filter(Boolean).length / 3;
  try {
    LearnerStore.load(dataDirectory).recordPassage(locale, { mode: payload.mode, score, at: now() }, headwords);
  } catch {
    return { status: "unavailable", reason: PASSAGE_RECORD_UNAVAILABLE };
  }
  return { status: "ok", version: RESULT_VERSION, score, correct, plannedWords: headwords };
}

/** The registered graded-passage question: validateQuestion runs the coverage checker and gradeAnswer banks the headwords. */
export function passageQuestionType(
  options: PassageQuestionOptions,
  dataDirectory: string,
  vocabulary: Vocabulary,
  canListen: () => boolean,
): PluginQuestionTypeDefinition {
  return {
    ...passageDefinition,
    validateQuestion: (context: PluginQuestionValidationContext<unknown>) =>
      validatePassageQuestion(context.input.payload, { vocabulary, dataDirectory, canListen: canListen(), segmenter: options.segmenter }),
    validateAnswer: (context: PluginQuestionAnswerValidationContext<unknown, unknown>) => validatePassageAnswer(context.answer),
    gradeAnswer: (gradingContext: PluginQuestionGradingContext<unknown, unknown>) => {
      gradingContext.signal.throwIfAborted();
      const context = gradingContext as PluginQuestionGradingContext<PassagePayload, PassageAnswer>;
      return gradePassageAnswer(context.input.payload, context.answer, vocabulary, dataDirectory, options.now ?? Date.now);
    },
  };
}
