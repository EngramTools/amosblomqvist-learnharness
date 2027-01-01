import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import type {
  PluginBackendContext,
  PluginProblemTypeDefinition,
  PluginProblemValidationContext,
  PluginQuestionTypeDefinition,
  PluginTools,
} from "learnharness-plugin-api";
import { fsrs, generatorParameters } from "ts-fsrs";
import { activate, type LanguageCoachBackendOptions } from "../../src/backend.ts";
import type { AssessmentResult, CoachLocale } from "../../src/judge-types.ts";
import type { ReadAloudPayload } from "../../src/read-aloud-contract.ts";
import { dueSpokenReviewTool } from "../../src/spoken-review-tool.ts";
import { encodeWav16kMono } from "../../src/wav-encoder.ts";
import { azureAssessmentPayload } from "./azure-assessment.ts";

const temporaryDirectories: string[] = [];
after(() => { for (const directory of temporaryDirectories) fs.rmSync(directory, { recursive: true, force: true }); });

export const MINUTE = 60_000;
export const TWO_DAYS = 2 * 24 * 60 * MINUTE;
export const START = Date.UTC(2026, 0, 1, 12);
export const fsrsEngine = fsrs(generatorParameters({ enable_fuzz: false }));

export function tempDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-review-"));
  temporaryDirectories.push(directory);
  return directory;
}

export const RECORDING = Buffer.from(encodeWav16kMono(new Float32Array(800), 16_000)).toString("base64");

type JudgedWord = Extract<AssessmentResult, { status: "ok" }>["words"][number];

/** An ok assessment of one word, scored `accuracy` overall. */
function drillOf(word: JudgedWord, accuracy: number): AssessmentResult {
  return { status: "ok", words: [word], scores: { accuracy, fluency: 80, completeness: 100 } };
}

const syllable = (id: string, pinyin: string, score: number) => ({ syllable: id, pinyin, score });

/** An en-US "think" assessment with the given θ score; a weak θ is heard as s. */
export function englishDrill(thetaScore: number): AssessmentResult {
  const heard = (phoneme: string, score: number) => ({ phoneme, score, heard: [phoneme === "θ" && score < 60 ? "s" : phoneme] });
  return drillOf({ word: "think", score: thetaScore, phonemes: [heard("θ", thetaScore), heard("ɪ", 90), heard("ŋ", 90), heard("k", 90)] }, thetaScore);
}

export function mandarinDrill(niScore: number): AssessmentResult {
  const score = (niScore + 90) / 2;
  return drillOf({ word: "你好", score, syllables: [syllable("ni3", "nǐ", niScore), syllable("hao3", "hǎo", 90)] }, score);
}

export type DueItem = {
  id: string;
  language: CoachLocale;
  kind: "phoneme" | "syllable";
  sound: string;
  text: string;
  due: number;
};

export type Backend = {
  directory: string;
  call: (name: string, input?: unknown) => Promise<unknown>;
  question: PluginQuestionTypeDefinition;
  problem: PluginProblemTypeDefinition;
  instructions: { agents: string[]; text: string }[];
  tools: PluginTools | undefined;
  dueItems: () => Promise<DueItem[]>;
  grade: (payload: ReadAloudPayload, questionId: string) => Promise<unknown>;
  process: (payload: Record<string, unknown>, submission?: unknown) => Promise<unknown>;
  cleanup: () => void;
};

export type FixtureOptions = {
  directory?: string;
  now: () => number;
  assessment: () => AssessmentResult;
  /** A raw Azure response body, used instead of the one built from `assessment`. */
  azureBody?: () => unknown;
  /** Answers TonePerfect requests, which Mandarin uses once a TonePerfect key is saved. */
  tonePerfectFetch?: typeof fetch;
};

/** A host registration that fills one slot and empties it when disposed. */
function slotRegistration<T>(fill: (value: T | undefined) => void): (value: T) => () => void {
  return value => {
    fill(value);
    return () => fill(undefined);
  };
}

/** Call a registered host callback with the fields every host call carries. */
async function invokeRegistered(callback: ((context: never) => unknown) | undefined, missing: string, context: object): Promise<unknown> {
  assert.ok(callback, missing);
  return callback({ chatId: "fixture", contractVersion: 1, signal: new AbortController().signal, ...context } as never);
}

const gradeWith = (question: PluginQuestionTypeDefinition | undefined, payload: ReadAloudPayload, questionId: string) =>
  invokeRegistered(question?.gradeAnswer, "the read-aloud question type is registered", {
    questionId,
    variant: "teach",
    input: { type: "check", nodeId: "node", question: "Read this aloud.", payload },
    answer: { recording: RECORDING },
  });

const processWith = (problem: PluginProblemTypeDefinition | undefined, payload: Record<string, unknown>, submission: unknown) =>
  invokeRegistered(problem?.processSubmission, "the spoken-review problem type is registered", {
    problemId: "problem-fixture",
    input: { statement: "Read the word aloud.", mode: "recall", modelSolution: "Say the target sound clearly.", payload },
    submission,
    thinking: "",
  });

export function backendFixture(options: FixtureOptions): Backend {
  const directory = options.directory ?? tempDirectory();
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  let question: PluginQuestionTypeDefinition | undefined;
  let problem: PluginProblemTypeDefinition | undefined;
  let tools: PluginTools | undefined;
  const instructions: { agents: string[]; text: string }[] = [];
  const runtime: LanguageCoachBackendOptions = {
    now: options.now,
    judge: {
      subscriptionKey: "k",
      region: "westus",
      fetch: async () => new Response(JSON.stringify(options.azureBody?.() ?? azureAssessmentPayload(options.assessment())), { status: 200 }),
    } as never,
    ...(options.tonePerfectFetch ? { tonePerfectJudge: { fetch: options.tonePerfectFetch } as never } : {}),
  };
  const slot = slotRegistration<PluginQuestionTypeDefinition>(value => { question = value; });
  const ctx = {
    dataDirectory: directory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType(value: PluginQuestionTypeDefinition) {
      // The lesson question type registers too; only read-aloud fills the graded slot.
      return value.id === "read-aloud" ? slot(value) : () => {};
    },
    registerProblemType(value: PluginProblemTypeDefinition) {
      if (value.id !== "spoken-review") return () => {};
      problem = value;
      return () => { problem = undefined; };
    },
    registerInstructions(value: { agents: string[]; text: string }) {
      instructions.push(value);
      return () => { instructions.splice(instructions.indexOf(value), 1); };
    },
    registerTools(value: PluginTools) {
      const names = value.create({ chatId: "fixture", agent: "practice" }).map(tool => tool.name);
      if (!names.includes("spoken_review_queue")) return () => {};
      tools = value;
      return () => { tools = undefined; };
    },
  } as unknown as PluginBackendContext;
  const cleanup = activate(ctx, runtime);
  const call = async (name: string, input?: unknown) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Missing handler ${name}`);
    return handler(input);
  };
  const dueItems = async (): Promise<DueItem[]> => {
    const tool = tools?.create({ chatId: "fixture", agent: "practice" }).find(candidate => candidate.name === "spoken_review_queue");
    assert.ok(tool, "practice receives the due-review tool");
    const result = await tool.execute("fixture-call", {}, new AbortController().signal);
    return (result.details as { items: DueItem[] }).items;
  };
  const grade = (payload: ReadAloudPayload, questionId: string) => gradeWith(question, payload, questionId);
  const process = (payload: Record<string, unknown>, submission: unknown = { recording: RECORDING }) => processWith(problem, payload, submission);
  return { directory, call, get question() { return question!; }, get problem() { return problem!; }, instructions, get tools() { return tools; }, dueItems, grade, process, cleanup };
}

/** Mandarin drill whose one over-long token carries `weakTail` as its last syllable. */
export function longPassageDrill(weakTail: number): AssessmentResult {
  const leading = Array.from({ length: 100 }, () => syllable("ni3", "nǐ", 90));
  return drillOf({ word: `${"你".repeat(100)}好`, score: 85, syllables: [...leading, syllable("hao3", "hǎo", weakTail)] }, 85);
}

export async function twoWeakDrills(backend: Backend, payload: ReadAloudPayload, start: number, setNow: (value: number) => void): Promise<void> {
  setNow(start);
  await backend.grade(payload, "question-1");
  setNow(start + MINUTE);
  await backend.grade(payload, "question-2");
}

export type Reviewed = { review: { rating: string | null; score: number | null; due: number | null } };

export function reviewOf(backend: Backend, payload: Record<string, unknown>): Promise<Reviewed> {
  return backend.process(payload) as Promise<Reviewed>;
}

export function validationOf(backend: Backend, payload: Record<string, unknown>): string[] | undefined {
  return backend.problem.validateProblem?.({
    chatId: "fixture",
    contractVersion: 1,
    input: { statement: "Read the word aloud.", mode: "recall", modelSolution: "Say the sound.", payload },
  } as PluginProblemValidationContext);
}
