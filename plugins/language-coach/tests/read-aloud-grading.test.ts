import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { PluginBackendContext, PluginQuestionGradingContext, PluginQuestionTypeDefinition } from "learnharness-plugin-api";
import { activate, readAloudQuestionType, type LanguageCoachBackendOptions } from "../src/backend.ts";
import type { AssessmentResult } from "../src/judge-types.ts";
import type { StoredSettings } from "../src/settings-store.ts";
import { gradeReadAloud } from "../src/read-aloud-grade.ts";
import { mapTonePerfectResponse } from "../src/toneperfect-judge.ts";
import { parseHTML } from "linkedom";
import type { ReadAloudAnswer, ReadAloudPayload, ReadAloudResult } from "../src/read-aloud-contract.ts";
import { encodeWav16kMono } from "../src/wav-encoder.ts";
import { azureAssessmentPayload } from "./support/azure-assessment.ts";
import { mountReadAloudResult } from "../src/read-aloud-result-view.ts";
import { ReviewStore } from "../src/review-store.ts";
import { scoreForReview, weakObservations } from "../src/weak-sounds.ts";
import { compactSapiLabel, mapSapiSyllable, toneMarkedPinyin } from "../src/sapi-syllable.ts";

const fixtureRoot = import.meta.dirname;
function readAzureFixture(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(fixtureRoot, "fixtures", name), "utf8"));
}

const temporaryDirectories: string[] = [];
after(() => { for (const directory of temporaryDirectories) fs.rmSync(directory, { recursive: true, force: true }); });

/** Azure heard /θ/ in "think" as /s/: one low phoneme with one heard alternative. */
const THINK_MISHEARD: AssessmentResult = {
  status: "ok",
  words: [{
    word: "think",
    score: 55,
    phonemes: [
      { phoneme: "θ", score: 20, heard: ["s"] },
      { phoneme: "ɪ", score: 90, heard: ["ɪ"] },
      { phoneme: "ŋ", score: 90, heard: ["ŋ"] },
      { phoneme: "k", score: 90, heard: ["k"] },
    ],
  }],
  scores: { accuracy: 55, fluency: 80, completeness: 100 },
};

type Grade = (context: PluginQuestionGradingContext<ReadAloudPayload, ReadAloudAnswer>) => Promise<ReadAloudResult>;

function fixture(judged: AssessmentResult) {
  let definition: PluginQuestionTypeDefinition | undefined;
  const instructions: { agents: string[]; text: string }[] = [];
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-grade-"));
  temporaryDirectories.push(dataDirectory);
  const cleanup = activate({
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle() { return () => {}; },
    registerQuestionType(value: PluginQuestionTypeDefinition) {
      if (value.id === "read-aloud") definition = value;
      return () => { if (value.id === "read-aloud") definition = undefined; };
    },
    registerProblemType() {
      return () => {};
    },
    registerInstructions(contribution: { agents: string[]; text: string }) {
      instructions.push(contribution);
      return () => {};
    },
    registerTools() {
      return () => {};
    },
  } as unknown as PluginBackendContext, {
    judge: {
      subscriptionKey: "test-key",
      region: "westus",
      fetch: async () => {
        // The stubbed judge seam: answer the short-audio request with the fixed assessment, or a failed status.
        return new Response(JSON.stringify(azureAssessmentPayload(judged)), { status: 200 });
      },
    } as never,
  });
  assert.ok(definition?.gradeAnswer, "activation registers the read-aloud question type");
  return { definition: definition!, instructions, cleanup };
}

function recordingBase64(): string {
  return Buffer.from(encodeWav16kMono(new Float32Array(800), 16_000)).toString("base64");
}

function gradingContext(payload: ReadAloudPayload, recording: string, signal: AbortSignal = new AbortController().signal): PluginQuestionGradingContext<ReadAloudPayload, ReadAloudAnswer> {
  return {
    chatId: "chat-fixture",
    questionId: "question-fixture",
    variant: "teach",
    contractVersion: 1,
    input: { type: "check", nodeId: "node-fixture", question: "Read this aloud.", payload },
    answer: { recording },
    signal,
  };
}

test("activation registers the read-aloud question and the teacher instructions", () => {
  const f = fixture(THINK_MISHEARD);
  assert.equal(f.definition.id, "read-aloud");
  assert.equal(f.definition.contractVersion, 1);
  assert.ok(f.definition.teach, "the teacher can pose the drill");
  const teacher = f.instructions.find(instruction => instruction.agents.includes("teacher"));
  assert.match(teacher?.text ?? "", /read.?aloud/i);
  assert.match(teacher?.text ?? "", /bundled dictionar/i);
  assert.match(teacher?.text ?? "", /pronunciation_lesson/i);
  assert.match(teacher?.text ?? "", /θ\/s|th-s/i);
  assert.match(teacher?.text ?? "", /tone-2-3/i);
  assert.ok(f.instructions.some(instruction => instruction.agents.includes("practice")), "practice gets spoken-review instructions");
  f.cleanup();
});

test("the opening questions can pose a recorded drill and are told to use it", () => {
  const f = fixture(THINK_MISHEARD);
  const tool = f.definition.probe?.toolName;
  assert.ok(tool, "the prober can pose the drill");
  assert.notEqual(tool, f.definition.teach?.toolName);
  const prober = f.instructions.filter(instruction => instruction.agents.includes("prober")).map(instruction => instruction.text).join(" ");
  assert.ok(prober.includes(tool), "the prober's instructions name its own tool");
  assert.doesNotMatch(prober, /\b(read_aloud|pronunciation_lesson|graded_passage)\b/, "the prober has none of the teacher's tools");
  f.cleanup();
});

test("grading think with θ heard as s saves a low θ with heard /s/", async () => {
  const f = fixture(THINK_MISHEARD);
  const grade = f.definition.gradeAnswer as unknown as Grade;
  const result = await grade(gradingContext({ text: "think", language: "en-US" }, recordingBase64()));
  assert.equal(result.status, "ok");
  assert.equal(result.status === "ok" ? result.words.length : 0, 1);
  const word = result.status === "ok" ? result.words[0]! : null;
  assert.equal(word?.word, "think");
  const lowTheta = word?.phonemes?.find(phoneme => phoneme.phoneme === "θ");
  assert.ok(lowTheta, "the θ phoneme is reported");
  assert.ok(lowTheta.score < 50, `θ scored low, got ${lowTheta.score}`);
  assert.equal(lowTheta.heard, "s");
  assert.equal(word?.phonemes?.find(phoneme => phoneme.phoneme === "ŋ")?.score, 90);
  f.cleanup();
});

test("a word missing from CMUdict reports no dictionary pronunciation", async () => {
  const f = fixture({ ...THINK_MISHEARD, words: [{ word: "qqzzvv", score: 60 }] });
  const grade = f.definition.gradeAnswer as unknown as Grade;
  const result = await grade(gradingContext({ text: "think qqzzvv", language: "en-US" }, recordingBase64()));
  const words = result.status === "ok" ? result.words : [];
  assert.equal(words[0]?.word, "think");
  assert.equal(words[1]?.word, "qqzzvv");
  assert.equal(words[1]?.noDictionaryPronunciation, true);
  assert.equal(words[1]?.phonemes, undefined);
  f.cleanup();
});

test("judge unavailability saves as a reason with no score", async () => {
  const f = fixture({ status: "unavailable", reason: "Azure recognition status was Mispronunciations." });
  const grade = f.definition.gradeAnswer as unknown as Grade;
  const result = await grade(gradingContext({ text: "think", language: "en-US" }, recordingBase64()));
  assert.deepEqual(result, { status: "unavailable", reason: "Azure recognition status was Mispronunciations." });
  f.cleanup();
});

test("Mandarin grading reports per-syllable pinyin with tone marks", async () => {
  const f = fixture({
    status: "ok",
    words: [{ word: "你好", score: 70, syllables: [{ syllable: "ni3", pinyin: "nǐ", score: 85 }, { syllable: "hao3", pinyin: "hǎo", score: 60 }] }],
    scores: { accuracy: 70, fluency: 80, completeness: 100 },
  });
  const grade = f.definition.gradeAnswer as unknown as Grade;
  const result = await grade(gradingContext({ text: "你好", language: "zh-CN" }, recordingBase64()));
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.deepEqual(word?.syllables?.map(syllable => syllable.pinyin), ["nǐ", "hǎo"]);
  assert.deepEqual(word?.syllables?.map(syllable => syllable.score), [85, 60]);
  f.cleanup();
});

test("judged words align by written form, not by index", () => {
  const judged: AssessmentResult = {
    status: "ok",
    words: [{ word: "world", score: 80 }, { word: "hello", score: 60 }],
    scores: { accuracy: 70, fluency: 80, completeness: 100 },
  };
  const result = gradeReadAloud("hello world", "en-US", judged);
  assert.equal(result.status, "ok");
  const words = result.status === "ok" ? result.words : [];
  assert.deepEqual(words.map(word => word.word), ["hello", "world"]);
  assert.deepEqual(words.map(word => word.score), [60, 80]);
});

test("in-order alignment leaves judged entries for tokens not yet matched by written form", () => {
  const judged: AssessmentResult = {
    status: "ok",
    words: [{ word: "hello", score: 60 }, { word: "misheard", score: 55 }],
    scores: { accuracy: 60 },
  };
  const result = gradeReadAloud("hello world", "en-US", judged);
  const words = result.status === "ok" ? result.words : [];
  assert.deepEqual(words.map(word => [word.word, word.score]), [["hello", 60], ["world", 55]]);
});

test("a judge phoneme count mismatch drops the per-phoneme detail instead of fabricating zeros", () => {
  const judged: AssessmentResult = {
    status: "ok",
    words: [{ word: "think", score: 70, phonemes: [{ phoneme: "θ", score: 42, heard: ["s"] }] }],
    scores: { accuracy: 70, fluency: 80, completeness: 100 },
  };
  const result = gradeReadAloud("think", "en-US", judged);
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.equal(word?.score, 70);
  assert.equal(word?.phonemes, undefined);
});

test("a Mandarin judged word that does not split like the drill text keeps only the word score", () => {
  const judged: AssessmentResult = {
    status: "ok",
    words: [
      { word: "你好", score: 70, syllables: [{ syllable: "ni3", pinyin: "nǐ", score: 85 }] },
      { word: "吗", score: 90 },
    ],
    scores: { accuracy: 70, fluency: 80, completeness: 100 },
  };
  const result = gradeReadAloud("你好 吗", "zh-CN", judged);
  const words = result.status === "ok" ? result.words : [];
  assert.deepEqual(words.map(word => word.word), ["你好", "吗"]);
  assert.deepEqual(words.map(word => word.score), [70, 90]);
  assert.equal(words[0]?.syllables, undefined);
});

test("a failing question registration unregisters all earlier instructions", () => {
  const calls: string[] = [];
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-grade-"));
  temporaryDirectories.push(dataDirectory);
  assert.throws(() => activate({
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle() { return () => {}; },
    registerQuestionType() { throw new Error("registration refused"); },
    registerInstructions() {
      calls.push("register");
      return () => calls.push("unregister");
    },
  } as unknown as PluginBackendContext, { judge: {} }));
  assert.deepEqual(calls, ["register", "register", "unregister", "unregister"]);
});

test("stopping grading aborts the judge request", { timeout: 2_000 }, async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const definition = readAloudQuestionType({
    judge: {
      fetch: async (_url: unknown, init: { signal?: AbortSignal }) => {
        requestSignal = init.signal;
        return await new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    } as never,
  }, () => ({ azureSpeechKey: "k", azureRegion: "r" }) as StoredSettings, os.tmpdir());
  const grade = definition.gradeAnswer as unknown as Grade;
  // The stub fetch is invoked synchronously inside assess, so the request signal is set once grading starts.
  const pending = grade(gradingContext({ text: "think", language: "en-US" }, recordingBase64(), controller.signal));
  assert.ok(requestSignal, "the judge request carries an abort signal");
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "unavailable");
});

/** Azure's documented detailed JSON for "think": nested scores, NBestPhonemes under PronunciationAssessment. */
function documentedThink(overrides: { phonemes?: unknown[]; wordErrorType?: string } = {}) {
  const phoneme = (symbol: string, accuracy: number, nbest?: [string, number][]) => ({
    Phoneme: symbol,
    PronunciationAssessment: {
      AccuracyScore: accuracy,
      ...(nbest ? { NBestPhonemes: nbest.map(([sound, score]) => ({ Phoneme: sound, Score: score })) } : {}),
    },
  });
  return {
    RecognitionStatus: "Success",
    NBest: [{
      PronunciationAssessment: { AccuracyScore: 55, FluencyScore: 80, CompletenessScore: 100 },
      Words: [{
        Word: "think",
        PronunciationAssessment: { AccuracyScore: 55, ErrorType: overrides.wordErrorType ?? "Mispronunciation" },
        Phonemes: overrides.phonemes ?? [
          phoneme("θ", 20, [["θ", 20], ["s", 70], ["f", 9]]),
          phoneme("ɪ", 90, [["ɪ", 90], ["i", 8]]),
          phoneme("ŋ", 90, [["ŋ", 90]]),
          phoneme("k", 90, [["k", 90]]),
        ],
      }],
    }],
  };
}

function backendGrade(options: LanguageCoachBackendOptions, settings: Partial<StoredSettings>): Grade {
  const definition = readAloudQuestionType(options, () => ({ azureSpeechKey: "k", azureRegion: "westus", ...settings }) as StoredSettings, fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-grade-pitch-")));
  return definition.gradeAnswer as unknown as Grade;
}

function respondWith(body: unknown): LanguageCoachBackendOptions {
  return { judge: { fetch: async () => new Response(JSON.stringify(body), { status: 200 }) } as never };
}

test("the real grader on Azure's documented en-US payload renders θ 20 (heard s)", async () => {
  const grade = backendGrade(respondWith(documentedThink()), {});
  const result = await grade(gradingContext({ text: "think", language: "en-US" }, recordingBase64()));
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.deepEqual(word?.phonemes?.[0], { phoneme: "θ", score: 20, heard: "s" });
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  mountReadAloudResult(container as unknown as HTMLElement, { result: result as never });
  assert.match(container.querySelector(".lh-coach-read-aloud__sounds")?.textContent ?? "", /θ 20 \(heard s\)/);
});

test("a phoneme Azure reported no alternatives for shows no heard sound, never the expected one", () => {
  const judged: AssessmentResult = {
    status: "ok",
    words: [{ word: "think", score: 70, phonemes: [
      { phoneme: "θ", score: 42, heard: [] },
      { phoneme: "ɪ", score: 90, heard: ["ɪ"] },
      { phoneme: "ŋ", score: 90, heard: [] },
      { phoneme: "k", score: 90, heard: ["k"] },
    ] }],
    scores: { accuracy: 70 },
  };
  const word = gradeReadAloud("think", "en-US", judged);
  const phonemes = word.status === "ok" ? word.words[0]?.phonemes : undefined;
  assert.deepEqual(phonemes?.[0], { phoneme: "θ", score: 42 });
  assert.equal(phonemes?.[0] !== undefined && "heard" in phonemes[0], false);
  assert.deepEqual(phonemes?.[1], { phoneme: "ɪ", score: 90, heard: "ɪ" });
});

test("a drill word the judge never returned has no score instead of a zero", () => {
  const judged: AssessmentResult = { status: "ok", words: [{ word: "hello", score: 60 }], scores: { accuracy: 60 } };
  const result = gradeReadAloud("hello world qqzzvv", "en-US", judged);
  const words = result.status === "ok" ? result.words : [];
  assert.deepEqual(words[0], { word: "hello", score: 60 });
  assert.deepEqual(words[1], { word: "world" });
  assert.deepEqual(words[2], { word: "qqzzvv", noDictionaryPronunciation: true });
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  mountReadAloudResult(container as unknown as HTMLElement, { result: result as never });
  const row = container.querySelector('[data-word="world"]');
  assert.equal(row?.getAttribute("data-score"), null);
  assert.match(row?.textContent ?? "", /score unavailable/);
});

test("a judged word that carries no score keeps no score", () => {
  const judged: AssessmentResult = {
    status: "ok",
    words: [{ word: "think", phonemes: [
      { phoneme: "θ", score: 20, heard: ["s"] }, { phoneme: "ɪ", score: 90, heard: [] },
      { phoneme: "ŋ", score: 90, heard: [] }, { phoneme: "k", score: 90, heard: [] },
    ] }, { word: "qqzzvv" }],
    scores: { accuracy: 60 },
  };
  const words = gradeReadAloud("think qqzzvv", "en-US", judged);
  const rows = words.status === "ok" ? words.words : [];
  assert.equal(rows[0] !== undefined && "score" in rows[0], false);
  assert.equal(rows[1] !== undefined && "score" in rows[1], false);
});

test("an Omission word renders as omitted, not as a score of 0", async () => {
  const grade = backendGrade(respondWith(documentedThink({ wordErrorType: "Omission" })), {});
  const result = await grade(gradingContext({ text: "think", language: "en-US" }, recordingBase64()));
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.deepEqual(word, { word: "think", omitted: true });
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  mountReadAloudResult(container as unknown as HTMLElement, { result: result as never });
  const row = container.querySelector('[data-word="think"]');
  assert.match(row?.textContent ?? "", /omitted/);
  assert.equal(row?.getAttribute("data-score"), null);
});

function tonePerfectGrade(): Grade {
  const fixturePath = path.join(import.meta.dirname, "fixtures", "toneperfect-zh-cn.json");
  const body = fs.readFileSync(fixturePath, "utf8");
  return backendGrade({ tonePerfectJudge: { fetch: async () => new Response(body, { status: 200 }) } as never }, { tonePerfectKey: "tp-key" });
}

test("TonePerfect's per-character 你好 result grades both characters", async () => {
  const result = await tonePerfectGrade()(gradingContext({ text: "你好", language: "zh-CN" }, recordingBase64()));
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.equal(word?.word, "你好");
  assert.deepEqual(word?.syllables?.map(syllable => syllable.pinyin), ["nǐ", "hǎo"]);
  assert.deepEqual(word?.syllables?.map(syllable => syllable.score), [65.6, 83]);
  // The provider scores per character, so the word's score is the mean of its characters', not 你's alone.
  assert.equal(word?.score, (65.6 + 83) / 2);
});

test("TonePerfect's per-character words grade a drill written as separate characters", async () => {
  const result = await tonePerfectGrade()(gradingContext({ text: "你 好", language: "zh-CN" }, recordingBase64()));
  const words = result.status === "ok" ? result.words : [];
  assert.deepEqual(words.map(word => [word.word, word.score, word.syllables?.map(syllable => syllable.pinyin)]), [
    ["你", 65.6, ["nǐ"]],
    ["好", 83, ["hǎo"]],
  ]);
});

test("a Mandarin drill the per-character judge result does not cover gets no wrong word score", async () => {
  const result = await tonePerfectGrade()(gradingContext({ text: "你好吗", language: "zh-CN" }, recordingBase64()));
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.deepEqual(word, { word: "你好吗" });
});

test("TonePerfect's partial 你 好 result saves no weak sound for the unscored 好", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-grade-"));
  temporaryDirectories.push(dataDirectory);
  const body = {
    assessable: true,
    scores: { pronunciation: 65.6, integrity: 100 },
    words: [
      { word: "你", pinyin: "nǐ", score: 65.6, phones: [] },
      { word: "好", pinyin: "hǎo", score: null, phones: [] },
    ],
  };
  const definition = readAloudQuestionType(
    { tonePerfectJudge: { fetch: async () => new Response(JSON.stringify(body), { status: 200 }) } as never },
    () => ({ tonePerfectKey: "tp-key" }) as StoredSettings,
    dataDirectory,
    ReviewStore.load(dataDirectory),
  );
  const grade = definition.gradeAnswer as unknown as Grade;
  const result = await grade(gradingContext({ text: "你 好", language: "zh-CN" }, recordingBase64()));
  assert.equal(result.status, "ok");
  const words = result.status === "ok" ? result.words : [];
  assert.deepEqual(words.map(word => [word.word, word.score]), [["你", 65.6], ["好", undefined]]);
  // The unscored 好 leaves nothing to record, and 你 scored above the weakness threshold: no weak observation.
  // (ReviewStore.find only returns scheduled items, so it cannot tell a recorded candidate from none.)
  assert.deepEqual(weakObservations("zh-CN", result), []);
  assert.equal(scoreForReview(result, "syllable", "hǎo"), undefined);
  assert.equal(scoreForReview(result, "syllable", "nǐ"), 65.6);
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  mountReadAloudResult(container as unknown as HTMLElement, { result: result as never });
  const hao = container.querySelector('[data-word="好"]');
  assert.match(hao?.textContent ?? "", /score unavailable/);
  assert.match(hao?.textContent ?? "", /hǎo unscored/);
  assert.doesNotMatch(hao?.textContent ?? "", /0/);
});

test("an unspaced 你好 with only 你 scored takes its word score from the scored character", async () => {
  const body = {
    assessable: true,
    scores: { pronunciation: 65.6, integrity: 100 },
    words: [
      { word: "你", pinyin: "nǐ", score: 65.6, phones: [] },
      { word: "好", pinyin: "hǎo", score: null, phones: [] },
    ],
  };
  const grade = backendGrade({ tonePerfectJudge: { fetch: async () => new Response(JSON.stringify(body), { status: 200 }) } as never }, { tonePerfectKey: "tp-key" });
  const result = await grade(gradingContext({ text: "你好", language: "zh-CN" }, recordingBase64()));
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.equal(word?.word, "你好");
  // The unscored 好 is left out of the mean: 65.6 over one scored character, not halved over two.
  assert.equal(word?.score, 65.6);
  assert.deepEqual(word?.syllables, [
    { syllable: "1", pinyin: "nǐ", score: 65.6 },
    { syllable: "2", pinyin: "hǎo" },
  ]);
});

/** TonePerfect's per-character shape: one judged word per spoken character, each with its own score. */
function perCharacterJudge(characters: string, scores: number[]): AssessmentResult {
  return mapTonePerfectResponse({
    assessable: true,
    scores: { overall: scores[0] },
    words: Array.from(characters).map((character, index) => ({
      word: character,
      pinyin: "ma1",
      score: scores[index],
      phones: [{ dimension: "tone", expected: "1", heard: "1", score: scores[index], decision: "correct" }],
    })),
  }, "zh-CN");
}

/** Every drill token in drill order: word, word score, syllable scores, no-dictionary flag. */
function rows(text: string, judged: AssessmentResult) {
  const result = gradeReadAloud(text, "zh-CN", judged);
  return (result.status === "ok" ? result.words : []).map(word => [word.word, word.score, word.syllables?.map(syllable => syllable.score), word.noDictionaryPronunciation]);
}

test("a repeated character in a longer token before it binds each score to its own spoken position", () => {
  assert.deepEqual(rows("妈妈 妈", perCharacterJudge("妈妈妈", [60, 80, 95])), [
    ["妈妈", 70, [60, 80], undefined],
    ["妈", 95, [95], undefined],
  ]);
});

test("a repeated character keeps its own score after a token with no dictionary pronunciation", () => {
  assert.deepEqual(rows("妈妈 … 妈", perCharacterJudge("妈妈妈", [60, 80, 95])), [
    ["妈妈", 70, [60, 80], undefined],
    ["…", undefined, undefined, true],
    ["妈", 95, [95], undefined],
  ]);
  assert.deepEqual(rows("妈 … 妈妈", perCharacterJudge("妈妈妈", [60, 80, 95])), [
    ["妈", 60, [60], undefined],
    ["…", undefined, undefined, true],
    ["妈妈", 87.5, [80, 95], undefined],
  ]);
});

test("a repeated 你 after 你好 takes the last spoken score, not the first", () => {
  assert.deepEqual(rows("你好 你", perCharacterJudge("你好你", [65.6, 83, 40])), [
    ["你好", (65.6 + 83) / 2, [65.6, 83], undefined],
    ["你", 40, [40], undefined],
  ]);
});

test("a repeated 看 after 看看 takes the last spoken score, not the first", () => {
  assert.deepEqual(rows("看看 看", perCharacterJudge("看看看", [95, 20, 60])), [
    ["看看", 57.5, [95, 20], undefined],
    ["看", 60, [60], undefined],
  ]);
});

test("equal scores on a repeated character grade the same either way", () => {
  assert.deepEqual(rows("妈 … 妈妈", perCharacterJudge("妈妈妈", [70, 70, 70])), [
    ["妈", 70, [70], undefined],
    ["…", undefined, undefined, true],
    ["妈妈", 70, [70, 70], undefined],
  ]);
});

test("a token with an omitted or unscored character gets no mean score", () => {
  const withMember = (member: { word: string; score?: number; omitted?: true }): AssessmentResult => ({
    status: "ok",
    words: [{ word: "你", score: 70 }, member],
    scores: { accuracy: 70 },
  });
  assert.deepEqual(rows("你好", withMember({ word: "好", omitted: true })), [["你好", undefined, undefined, undefined]]);
  assert.deepEqual(rows("你好", withMember({ word: "好" })), [["你好", undefined, undefined, undefined]]);
  assert.deepEqual(rows("你好", withMember({ word: "好", score: 90 })), [["你好", 80, undefined, undefined]]);
});

test("an omitted lone character stays omitted instead of becoming a score", () => {
  const judged: AssessmentResult = {
    status: "ok",
    words: [{ word: "你", score: 70 }, { word: "好", omitted: true }],
    scores: { accuracy: 70 },
  };
  const result = gradeReadAloud("你 好", "zh-CN", judged);
  // The judge scored 你 but gave no syllable breakdown, so that is said; 好 stays omitted.
  assert.deepEqual(result.status === "ok" ? result.words : [], [{ word: "你", score: 70, noSyllableDetail: true }, { word: "好", omitted: true }]);
});

test("Azure's recorded 你好 SAPI payload grades per-syllable pinyin through gradeAnswer", async () => {
  const grade = backendGrade(respondWith(readAzureFixture("azure-zh-cn.json")), {});
  const result = await grade(gradingContext({ text: "你好", language: "zh-CN" }, recordingBase64()));
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.equal(word?.word, "你好");
  assert.deepEqual(word?.syllables?.map(syllable => [syllable.pinyin, syllable.score]), [["nǐ", 90], ["hǎo", 92]]);
});

test("Azure's repeated 妈妈 妈 SAPI payload binds three ma1 syllables in drill order", async () => {
  const grade = backendGrade(respondWith(readAzureFixture("azure-zh-cn-repeat.json")), {});
  const result = await grade(gradingContext({ text: "妈妈 妈", language: "zh-CN" }, recordingBase64()));
  const words = result.status === "ok" ? result.words : [];
  assert.deepEqual(words.map(word => word.word), ["妈妈", "妈"]);
  // Every recorded "ma 1" binds as the judge's own syllable, not as the drill text's neutral tone.
  assert.deepEqual(words.map(word => word.syllables?.map(syllable => syllable.syllable)), [["ma1", "ma1"], ["ma1"]]);
  assert.deepEqual(words.map(word => word.syllables?.map(syllable => [syllable.pinyin, syllable.score])), [
    [["mā", 100], ["mā", 100]],
    [["mā", 100]],
  ]);
});

test("an IPA-shaped Azure zh-CN payload saves no syllable detail and the result view says so", async () => {
  const grade = backendGrade(respondWith(readAzureFixture("azure-zh-cn-ipa.json")), {});
  const result = await grade(gradingContext({ text: "你好", language: "zh-CN" }, recordingBase64()));
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.equal(word?.syllables, undefined);
  assert.equal(word?.noSyllableDetail, true);
  assert.equal(word?.score, 95);
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  mountReadAloudResult(container as unknown as HTMLElement, { result: result as never });
  assert.match(container.textContent ?? "", /no syllable detail/);
});

test("a single-character zh-CN word the judge scored without syllable detail is marked as such", () => {
  const judged: AssessmentResult = {
    status: "ok",
    words: [{ word: "妈", score: 90 }],
    scores: { accuracy: 90 },
  };
  const result = gradeReadAloud("妈", "zh-CN", judged);
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.equal(word?.score, 90);
  assert.equal(word?.syllables, undefined);
  assert.equal(word?.noSyllableDetail, true);
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  mountReadAloudResult(container as unknown as HTMLElement, { result: result as never });
  assert.match(container.textContent ?? "", /no syllable detail/);
});

test("Azure's neutral tone 5 is the unmarked pinyin, and a malformed label is left alone", () => {
  assert.equal(toneMarkedPinyin("ma5"), "ma");
  assert.equal(toneMarkedPinyin("ma1"), "mā");
  assert.equal(toneMarkedPinyin("ni3"), "nǐ");
  // Only a syllable label is converted, so a payload that is not one is shown as it came.
  assert.equal(toneMarkedPinyin("<img>3"), "<img>3");
});

test("Azure's ü spellings (ue after l or n, v for ü) read as the pinyin they stand for", () => {
  // The finals table of Azure's zh-CN phone set writes 略 as `lue 4` and 女 as `nv 3`.
  const spelled: [compact: string, pinyin: string][] = [
    ["lue4", "lüè"],
    ["nue4", "nüè"],
    ["lve4", "lüè"],
    ["nv3", "nǚ"],
    ["lv4", "lǜ"],
    // After j, q, x and y the plain ue is already the dictionary's spelling.
    ["xue2", "xué"],
  ];
  for (const [compact, pinyin] of spelled) assert.equal(toneMarkedPinyin(compact), pinyin, compact);
});

test("a recorded zh-CN word with ü syllables renders lüè on the answered card, not luè", async () => {
  const phoneme = (label: string, score: number) => ({ Phoneme: label, AccuracyScore: score });
  const body = {
    RecognitionStatus: "Success",
    NBest: [{
      AccuracyScore: 88, FluencyScore: 90, CompletenessScore: 100,
      Words: [{ Word: "策略", AccuracyScore: 88, ErrorType: "None", Phonemes: [phoneme("ce 4", 88), phoneme("lue 4", 87)] }],
    }],
  };
  const result = await backendGrade(respondWith(body), {})(gradingContext({ text: "策略", language: "zh-CN" }, recordingBase64()));
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.deepEqual(word?.syllables?.map(syllable => syllable.pinyin), ["cè", "lüè"]);
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  mountReadAloudResult(container as unknown as HTMLElement, { result: result as never });
  assert.match(container.textContent ?? "", /lüè 87/);
});

test("a lone erhua word shows the fused syllable on its character and leaves 儿 unscored", async () => {
  const phoneme = (label: string, score: number) => ({ Phoneme: label, AccuracyScore: score });
  // The docs' `hui r 4` for 一会儿: Azure gives two syllables where pinyin-pro expects three.
  const body = {
    RecognitionStatus: "Success",
    NBest: [{
      AccuracyScore: 85, FluencyScore: 90, CompletenessScore: 100,
      Words: [{ Word: "一会儿", AccuracyScore: 85, ErrorType: "None", Phonemes: [phoneme("yi 1", 90), phoneme("hui r 4", 80)] }],
    }],
  };
  const result = await backendGrade(respondWith(body), {})(gradingContext({ text: "一会儿", language: "zh-CN" }, recordingBase64()));
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.equal(word?.score, 85);
  assert.equal(word?.noSyllableDetail, undefined);
  assert.deepEqual(word?.syllables?.map(syllable => [syllable.pinyin, syllable.score]), [["yī", 90], ["huìr", 80], ["er", undefined]]);
});

test("a SAPI label needs a base before its tone: a bare tone digit is no syllable", () => {
  assert.equal(compactSapiLabel("3"), undefined);
  assert.equal(compactSapiLabel("ni 3"), "ni3");
  assert.equal(mapSapiSyllable({ Phoneme: "3" }, () => 90), undefined);
});

test("a repeated English word takes the judged entries in the order they were spoken", () => {
  const judged: AssessmentResult = {
    status: "ok",
    words: [{ word: "hello", score: 60 }, { word: "hello", score: 90 }],
    scores: { accuracy: 75 },
  };
  const result = gradeReadAloud("hello hello", "en-US", judged);
  assert.deepEqual((result.status === "ok" ? result.words : []).map(word => word.score), [60, 90]);
});

/** An Azure-shaped result for an unspaced drill: named syllables only, no word the drill can match. */
function syllableJudge(ids: string[], scores: number[]): AssessmentResult {
  return {
    status: "ok",
    words: [],
    syllables: ids.map((id, index) => ({ syllable: id, pinyin: toneMarkedPinyin(id), score: scores[index]! })),
    scores: { accuracy: 80 },
  };
}

/** Per token: the syllable scores, `null` for a syllable left unscored, or no detail at all. */
function syllableScores(text: string, judged: AssessmentResult) {
  const result = gradeReadAloud(text, "zh-CN", judged);
  return (result.status === "ok" ? result.words : []).map(word => word.syllables?.map(syllable => syllable.score ?? null));
}

// 我们明天去北京看朋友
const SENTENCE = ["wo3", "men5", "ming2", "tian1", "qu4", "bei3", "jing1", "kan4", "peng2", "you3"];
const SENTENCE_SCORES = [11, 22, 33, 44, 55, 66, 77, 88, 99, 100];

test("a syllable missing mid-sentence is left unscored and the others keep their own scores", () => {
  const without = <T>(list: T[]) => list.filter((_, index) => index !== 4);
  const judged = syllableJudge(without(SENTENCE), without(SENTENCE_SCORES));
  const result = gradeReadAloud("我们明天去北京看朋友", "zh-CN", judged);
  const word = result.status === "ok" ? result.words[0] : undefined;
  assert.deepEqual(word?.syllables?.map(syllable => syllable.score), [11, 22, 33, 44, undefined, 66, 77, 88, 99, 100]);
  assert.equal(word?.syllables?.[4]?.pinyin, "qù");
  assert.equal(word?.score, (11 + 22 + 33 + 44 + 66 + 77 + 88 + 99 + 100) / 9);
});

test("a fused erhua syllable scores its character and leaves 儿 unscored", () => {
  assert.deepEqual(syllableScores("我们一会儿去", syllableJudge(["wo3", "men5", "yi1", "huir4", "qu4"], [10, 20, 30, 40, 50])), [
    [10, 20, 30, 40, null, 50],
  ]);
});

test("a judged syllable that matches no character leaves the character beside it unscored", () => {
  assert.deepEqual(syllableScores("我们明天去", syllableJudge(["wo3", "men5", "shi4", "qu4"], [10, 20, 30, 40])), [
    [10, 20, null, null, 40],
  ]);
});

test("an extra judged syllable is dropped without shifting scores", () => {
  assert.deepEqual(syllableScores("我很好", syllableJudge(["wo3", "a5", "hen3", "hao3"], [10, 20, 30, 40])), [[10, 30, 40]]);
});

test("a repeated syllable beside the gap keeps each score on its own side", () => {
  assert.deepEqual(syllableScores("妈妈很忙", syllableJudge(["ma1", "ma5", "mang2"], [10, 20, 30])), [[10, 20, null, 30]]);
  assert.deepEqual(syllableScores("谢谢你", syllableJudge(["xie4", "ni3"], [10, 20])), [[10, null, 20]]);
});

test("a gap in the second token leaves the first token's run alone", () => {
  assert.deepEqual(syllableScores("你好 我很忙", syllableJudge(["ni3", "hao3", "wo3", "mang2"], [10, 20, 30, 40])), [
    [10, 20],
    [30, null, 40],
  ]);
});

test("a tone difference and Azure's ü spelling still pair on the base", () => {
  assert.deepEqual(syllableScores("绿色很好", syllableJudge(["lv4", "se4", "hao2"], [10, 20, 30])), [[10, 20, null, 30]]);
});

test("judged syllables unrelated to the text give no syllable detail", () => {
  assert.deepEqual(syllableScores("我很好", syllableJudge(["ta1", "shi4"], [10, 20])), [undefined]);
});

test("unnamed syllables with a count mismatch give a drill no score", () => {
  const judged: AssessmentResult = {
    status: "ok",
    words: [],
    syllables: [{ syllable: "我", pinyin: "wǒ", score: 60 }, { syllable: "好", pinyin: "hǎo", score: 90 }],
    scores: { accuracy: 75 },
  };
  const result = gradeReadAloud("我很好", "zh-CN", judged);
  assert.deepEqual(result.status === "ok" ? result.words : [], [{ word: "我很好" }]);
});
