import fs from "node:fs";
import path from "node:path";
import type {
  PluginBackendContext,
  PluginInstructions,
  PluginProblemSubmissionValidationContext,
  PluginProblemTypeDefinition,
  PluginProblemValidationContext,
  PluginTools,
} from "learnharness-plugin-api";
import { activate, type LanguageCoachBackendOptions } from "../../src/backend.ts";
import type { AssessmentResult, CoachLocale } from "../../src/judge-types.ts";
import type { BankWord } from "../../src/learner-store.ts";
import type { WordReviewPayload } from "../../src/word-review-contract.ts";
import type { DueWordReview, WordReviewTool } from "../../src/word-review-tool.ts";
import { azureAssessmentPayload } from "./azure-assessment.ts";
import { englishDrill, RECORDING, tempDirectory } from "./spoken-review-fixture.ts";

/** A tiny word list with glosses in the dictionary's gloss language (Chinese for en-US, English for zh-CN). */
export const WORD_REVIEW_EN_VOCAB = {
  entries: [
    ["water", 1, "", ["水"]],
    ["hello", 1, "", ["你好"]],
    ["go", 1, "", ["去"]],
    ["eat", 1, "", ["吃"]],
    ["think", 2, "", ["思考"]],
    ["boat", 2, "", ["船"]],
    ["anchor", 2, "", ["锚"]],
    ["harbor", 2, "", ["港口"]],
    ["cargo", 3, "", ["货物"]],
    ["ferry", 3, "", ["渡船"]],
    ["deck", 3, "", ["甲板"]],
    ["port", 3, "", ["港口"]],
  ] as Array<[string, number, string, string[]]>,
  aliases: [] as Array<[string, { headword: string; band: number }]>,
  inflections: [] as Array<[string, { headword: string; band: number }]>,
};

export const WORD_REVIEW_ZH_VOCAB = [
  ["水", "shuǐ", 1],
  ["你好", "nǐ hǎo", 1],
  ["朋友", "péng you", 1],
  ["学习", "xué xí", 1],
  ["我们", "wǒ men", 1],
  ["周末", "zhōu mò", 3],
  ["经济", "jīng jì", 5],
  ["环境", "huán jìng", 6],
] as Array<[string, string, number]>;

export const WORD_REVIEW_ZH_GLOSSES: Record<string, string[]> = {
  "水": ["water"],
  "你好": ["hello"],
  "朋友": ["friend"],
  "学习": ["study"],
  "我们": ["we"],
  "周末": ["weekend"],
  "经济": ["economy"],
  "环境": ["environment"],
};

const DEFAULT_SETTINGS = { azureSpeechKey: "k", azureRegion: "westus", targetLanguage: "en-US" };

export type WordReviewFixtureOptions = {
  now: () => number;
  assessment?: () => AssessmentResult;
  azureBody?: () => unknown;
  tonePerfectFetch?: typeof fetch;
  settings?: Record<string, unknown>;
};

export type WordReviewBackend = {
  directory: string;
  dataDirectory: string;
  call: (name: string, input?: unknown) => Promise<unknown>;
  problem: PluginProblemTypeDefinition;
  /** Every instruction contribution the activated backend registered. */
  instructions: PluginInstructions[];
  queue: () => Promise<{ items: DueWordReview[]; text: string }>;
  process: (payload: WordReviewPayload, submission: unknown) => Promise<unknown>;
  validateProblem: (payload: WordReviewPayload) => string[] | undefined;
  validateSubmission: (payload: WordReviewPayload, submission: unknown) => string[] | undefined;
  cleanup: () => void;
};

/** The committed fixture vocabulary written into the production loader's layout: <root>/plugin/vocab and <root>/data. */
export function writeWordReviewFixture(directory: string, dataDirectory: string): void {
  const vocab = path.join(directory, "vocab");
  fs.mkdirSync(vocab, { recursive: true });
  fs.mkdirSync(dataDirectory, { recursive: true });
  fs.writeFileSync(path.join(vocab, "en-US.json"), JSON.stringify(WORD_REVIEW_EN_VOCAB));
  fs.writeFileSync(path.join(vocab, "zh-CN.json"), JSON.stringify(WORD_REVIEW_ZH_VOCAB));
  fs.writeFileSync(path.join(vocab, "zh-CN-glosses.json"), JSON.stringify(WORD_REVIEW_ZH_GLOSSES));
}

/** Overwrite the learner profile with the given bank words for one locale. */
export function writeLearner(dataDirectory: string, locale: CoachLocale, words: BankWord[]): void {
  fs.writeFileSync(path.join(dataDirectory, "learner.json"), `${JSON.stringify({ version: 1, locales: { [locale]: { words, passages: [] } } })}\n`);
}

/** A backend activated exactly as backend.test.ts does, over the fixture vocabulary and a stubbed Azure judge. */
export function wordReviewFixture(options: WordReviewFixtureOptions): WordReviewBackend {
  const root = tempDirectory();
  const directory = path.join(root, "plugin");
  const dataDirectory = path.join(root, "data");
  writeWordReviewFixture(directory, dataDirectory);
  fs.writeFileSync(path.join(dataDirectory, "settings.json"), `${JSON.stringify(options.settings ?? DEFAULT_SETTINGS)}\n`);

  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  let problem: PluginProblemTypeDefinition | undefined;
  const tools: PluginTools[] = [];
  const instructions: PluginInstructions[] = [];
  const runtime: LanguageCoachBackendOptions = {
    now: options.now,
    judge: {
      subscriptionKey: "k",
      region: "westus",
      fetch: async () => new Response(JSON.stringify(options.azureBody?.() ?? azureAssessmentPayload(options.assessment?.() ?? englishDrill(90))), { status: 200 }),
    } as never,
    ...(options.tonePerfectFetch ? { tonePerfectJudge: { fetch: options.tonePerfectFetch } as never } : {}),
  };
  const ctx = {
    directory,
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType() {
      return () => {};
    },
    registerProblemType(value: PluginProblemTypeDefinition) {
      if (value.id === "word-review") problem = value;
      return () => {};
    },
    registerInstructions(value: PluginInstructions) {
      instructions.push(value);
      return () => {};
    },
    registerTools(value: PluginTools) {
      tools.push(value);
      return () => {};
    },
  } as unknown as PluginBackendContext;
  const cleanup = activate(ctx, runtime);
  const call = async (name: string, input?: unknown) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Missing handler ${name}`);
    return handler(input);
  };
  const queue = async (): Promise<{ items: DueWordReview[]; text: string }> => {
    const created = tools.flatMap(contribution => contribution.create({ chatId: "fixture", agent: "practice" }));
    const tool = created.find(candidate => candidate.name === "word_review_queue") as unknown as WordReviewTool | undefined;
    if (!tool) throw new Error("practice receives the due-word tool");
    const result = await tool.execute("fixture-call", {}, new AbortController().signal);
    return { items: result.details.items, text: result.content[0]?.text ?? "" };
  };
  const validateProblem = (payload: WordReviewPayload) => problem?.validateProblem?.({
    chatId: "fixture",
    contractVersion: 1,
    input: { statement: "Choose the meaning.", mode: "recall", modelSolution: "The meaning.", payload },
  } as PluginProblemValidationContext);
  const validateSubmission = (payload: WordReviewPayload, submission: unknown) => problem?.validateSubmission?.({
    chatId: "fixture",
    contractVersion: 1,
    problemId: "problem-fixture",
    input: { statement: "Choose the meaning.", mode: "recall", modelSolution: "The meaning.", payload },
    submission,
  } as PluginProblemSubmissionValidationContext);
  const process = async (payload: WordReviewPayload, submission: unknown): Promise<unknown> => {
    if (!problem?.processSubmission) throw new Error("the word-review problem type is registered");
    return problem.processSubmission({
      chatId: "fixture",
      contractVersion: 1,
      problemId: "problem-fixture",
      input: { statement: "Choose the meaning.", mode: "recall", modelSolution: "The meaning.", payload },
      submission,
      thinking: "",
      signal: new AbortController().signal,
    } as never);
  };
  return {
    directory,
    dataDirectory,
    call,
    get problem() {
      if (!problem) throw new Error("The word-review problem type is not registered.");
      return problem;
    },
    instructions,
    queue,
    process,
    validateProblem,
    validateSubmission,
    cleanup,
  };
}

export { RECORDING };
