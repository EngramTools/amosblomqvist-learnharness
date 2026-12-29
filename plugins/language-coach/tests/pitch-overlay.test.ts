import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { ServerResponse } from "node:http";
import type { PluginBackendContext, PluginQuestionGradingContext, PluginQuestionTypeDefinition } from "learnharness-plugin-api";
import { activate, type LanguageCoachBackendOptions } from "../src/backend.ts";
import { mountReadAloudResult } from "../src/read-aloud-result-view.ts";
import { acceptTimings, alignedSyllableTimings, pitchCurve } from "../src/read-aloud-pitch.ts";
import type { AssessmentResult } from "../src/judge-types.ts";
import type { PitchOverlay, ReadAloudResult } from "../src/read-aloud-contract.ts";
import type { ReadAloudAnswer, ReadAloudPayload } from "../src/read-aloud-contract.ts";
import { encodeWav16kMono } from "../src/wav-encoder.ts";
import { parseHTML } from "linkedom";

const fixtureRoot = import.meta.dirname;
function readFixture(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(fixtureRoot, "fixtures", name), "utf8"));
}

const temporaryDirectories: string[] = [];
const stubs: { close: () => Promise<void> }[] = [];
after(() => {
  for (const directory of temporaryDirectories) fs.rmSync(directory, { recursive: true, force: true });
  for (const stub of stubs) void stub.close();
});

function tempDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-overlay-"));
  temporaryDirectories.push(directory);
  return directory;
}

type VoicedRun = { from: number; to: number; startHz: number; endHz: number };

/** One second of mono samples, voiced only inside the runs, whose pitch glides linearly from startHz to endHz. */
function contourSamples(runs: readonly VoicedRun[]): Float32Array {
  const sampleRate = 16_000;
  const samples = new Float32Array(sampleRate);
  let phase = 0;
  for (let index = 0; index < samples.length; index++) {
    const seconds = index / sampleRate;
    const run = runs.find(candidate => seconds >= candidate.from && seconds < candidate.to);
    if (!run) continue;
    const frequency = run.startHz + (run.endHz - run.startHz) * ((seconds - run.from) / (run.to - run.from));
    phase += 2 * Math.PI * frequency / sampleRate;
    samples[index] = 0.4 * Math.sin(phase);
  }
  return samples;
}

/** The learner's known contour: rising through nǐ (to the fixture's 0.224 s cut), falling through hǎo. */
const LEARNER_RUNS: VoicedRun[] = [
  // Voiced exactly inside the ToneP fixture's syllable windows, so every syllable slice is voiced.
  { from: 0.05, to: 0.224, startHz: 150, endHz: 230 },
  { from: 0.23, to: 0.661, startHz: 230, endHz: 110 },
];

/** The reference clip's own contour and pacing: it starts later, nǐ falls high and hǎo rises low. */
const REFERENCE_RUNS: VoicedRun[] = [
  { from: 0.3, to: 0.6, startHz: 260, endHz: 220 },
  { from: 0.65, to: 0.95, startHz: 130, endHz: 170 },
];

/** The reference assessment's syllable bounds: they differ from the learner's fixture bounds. */
const REFERENCE_BOUNDS: [number, number][] = [[0.28, 0.62], [0.62, 0.97]];

function learnerWav(): Uint8Array {
  return encodeWav16kMono(contourSamples(LEARNER_RUNS), 16_000);
}

const REFERENCE_WAV = encodeWav16kMono(contourSamples(REFERENCE_RUNS), 16_000);

/** The ToneP fixture with each syllable's phones moved to the given [start, end] bounds; extra bounds clone the last word. */
function toneperfectWithBounds(bounds: readonly [number, number][]): unknown {
  const body = structuredClone(readFixture("toneperfect-zh-cn.json")) as { words: { phones: { start: number; end: number }[] }[] };
  const template = body.words[body.words.length - 1]!;
  body.words = bounds.map(([start, end], index) => {
    const word = structuredClone(body.words[index] ?? template);
    for (const phone of word.phones) { phone.start = start; phone.end = end; }
    return word;
  });
  return body;
}

type Grade = (context: PluginQuestionGradingContext<ReadAloudPayload, ReadAloudAnswer>) => Promise<ReadAloudResult>;

type Hosts = {
  /** Which judge answers the assessments; both return the fixture unless a body below overrides it. */
  judge: "toneperfect" | "azure";
  /** The TTS stub's behaviour for the reference clip request. */
  referenceTts: { status: number; body?: "malformed" | "stall" } | "missing-key";
  /** Overrides the judge's fixture body (a mutated fixture copy) for the learner assessment. */
  judgeBody?: unknown;
  /** Overrides the body of the reference assessment (the judge's second call); defaults to judgeBody. */
  referenceJudgeBody?: unknown;
  /** The reference assessment (the judge's second call) fails instead of returning the fixture. */
  referenceAssessmentFails?: true;
  /** Every judge call fails, so the learner assessment itself is unavailable. */
  judgeUnavailable?: true;
  /** Runs on every judge call with its 1-based number and request signal; a returned promise holds the response back. */
  onJudgeCall?: (call: number, signal: AbortSignal | undefined) => Promise<void> | void;
};

function backendFixture(dataDirectory: string, hosts: Hosts): {
  /** The graded result with its stored curves loaded back, as the result view sees it. */
  grade: Grade;
  /** The graded result exactly as the host saves it and sends it to the model. */
  gradeSaved: Grade;
  call: (name: string, input?: unknown) => Promise<unknown>;
  cleanup: () => void;
  /** How many reference TTS requests the stub has seen. */
  ttsRequests: () => number;
  /** The signal of the last reference TTS request. */
  ttsSignal: () => AbortSignal | undefined;
  /** Resolves once the reference TTS request is in flight. */
  ttsStarted: Promise<void>;
} {
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  const ctx = {
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType(value: PluginQuestionTypeDefinition) {
      if (value.id === "read-aloud") definition = value;
      return () => { if (value.id === "read-aloud") definition = undefined; };
    },
    registerProblemType() { return () => {}; },
    registerTools() { return () => {}; },
    registerInstructions() { return () => {}; },
  } as unknown as PluginBackendContext;
  let definition: PluginQuestionTypeDefinition | undefined;
  const runtime: LanguageCoachBackendOptions = {};
  let ttsRequests = 0;
  let ttsSignal: AbortSignal | undefined;
  const ttsStarted = Promise.withResolvers<void>();
  const judgeBody = hosts.judgeBody ?? (hosts.judge === "toneperfect" ? readFixture("toneperfect-zh-cn.json") : readFixture("azure-zh-cn.json"));
  // The learner is assessed first; the reference assessment is the judge's second call.
  let judgeCalls = 0;
  const judgeRespond = async (_input: unknown, init?: { signal?: AbortSignal }) => {
    judgeCalls += 1;
    await hosts.onJudgeCall?.(judgeCalls, init?.signal);
    return judgeAnswer(hosts, judgeCalls, judgeBody);
  };
  if (hosts.judge === "toneperfect") {
    runtime.tonePerfectJudge = { fetch: judgeRespond } as never;
  } else {
    runtime.judge = { fetch: judgeRespond } as never;
  }
  if (hosts.referenceTts !== "missing-key") {
    const { status, body } = hosts.referenceTts;
    runtime.referenceTts = {
      endpointBase: "http://127.0.0.1:1",
      fetch: async (_input: unknown, init?: { signal?: AbortSignal }) => {
        ttsRequests += 1;
        ttsSignal = init?.signal;
        ttsStarted.resolve();
        // A stalled request only settles when its own signal aborts.
        if (body === "stall") {
          const stalled = Promise.withResolvers<Response>();
          init?.signal?.addEventListener("abort", () => stalled.reject(new Error("aborted")), { once: true });
          return await stalled.promise;
        }
        const audio = body === "malformed" ? Buffer.from("not a wav file") : Buffer.from(REFERENCE_WAV);
        return new Response(status < 300 ? audio : "failed", { status, ...(status < 300 ? { headers: { "content-type": "audio/wav" } } : {}) });
      },
    } as never;
  }
  const cleanup = activate(ctx, runtime);
  assert.ok(definition?.gradeAnswer, "activation registers the read-aloud question type");
  return {
    grade: async context => {
      const result = await (definition!.gradeAnswer as unknown as Grade)(context);
      if (result.status !== "ok" || result.pitch?.mode !== "stored") return result;
      return { ...result, pitch: await handlers.get("load-pitch")!({ ref: result.pitch.ref }) as PitchOverlay };
    },
    gradeSaved: definition!.gradeAnswer as unknown as Grade,
    call: async (name, input) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Missing handler ${name}`);
      return handler(input);
    },
    cleanup,
    ttsRequests: () => ttsRequests,
    ttsSignal: () => ttsSignal,
    ttsStarted: ttsStarted.promise,
  };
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

/** A zh-CN grade of 你好 with the saved settings, through the registered gradeAnswer. */
async function gradeZh(hosts: Hosts, settings: Record<string, unknown>, recording: Uint8Array = learnerWav(), text = "你好"): Promise<ReadAloudResult> {
  const backend = backendFixture(tempDirectory(), hosts);
  await backend.call("save-settings", { key: "azure-key", region: "westus", targetLanguage: "zh-CN", ...settings });
  return backend.grade(gradingContext({ text, language: "zh-CN" }, Buffer.from(recording).toString("base64")));
}

const TONEP = { judge: "toneperfect", referenceTts: { status: 200 }, referenceJudgeBody: toneperfectWithBounds(REFERENCE_BOUNDS) } as const;

/** The Azure fixture with its two phonemes (one per syllable) moved to the given [start, end] bounds, in seconds. */
function azureWithBounds(bounds: readonly [number, number][]): unknown {
  const body = structuredClone(readFixture("azure-zh-cn.json")) as { NBest: { Words: { Phonemes: { Offset: number; Duration: number }[] }[] }[] };
  body.NBest[0]!.Words[0]!.Phonemes.forEach((phoneme, index) => {
    const [start, end] = bounds[index]!;
    phoneme.Offset = Math.round(start * 1e7);
    phoneme.Duration = Math.round((end - start) * 1e7);
  });
  return body;
}

const AZURE = { judge: "azure", referenceTts: { status: 200 }, referenceJudgeBody: azureWithBounds(REFERENCE_BOUNDS) } as const;

/** The judge's reply to one call: the reference assessment (the second call) may carry its own body or fail. */
function judgeAnswer(hosts: Hosts, call: number, learnerBody: unknown): Response {
  const failed = hosts.judgeUnavailable === true || (hosts.referenceAssessmentFails === true && call >= 2);
  if (failed) return new Response("assessment failed", { status: 500 });
  const body = call >= 2 ? hosts.referenceJudgeBody ?? learnerBody : learnerBody;
  return new Response(JSON.stringify(body), { status: 200 });
}

function voiced(curve: readonly (number | null)[]): number[] {
  return curve.filter((value): value is number => value !== null);
}


function assertOk(result: ReadAloudResult): Extract<ReadAloudResult, { status: "ok" }> {
  assert.equal(result.status, "ok");
  return result as Extract<ReadAloudResult, { status: "ok" }>;
}

function withoutTimings(name: string): unknown {
  const body = structuredClone(readFixture(name)) as { words: { phones: Record<string, unknown>[] }[] };
  for (const word of body.words) for (const phone of word.phones) { delete phone.start; delete phone.end; }
  return body;
}

function azureWithoutOffsets(): unknown {
  const body = structuredClone(readFixture("azure-zh-cn.json")) as { NBest: { Words: { Phonemes: Record<string, unknown>[] }[] }[] };
  for (const phoneme of body.NBest[0]!.Words[0]!.Phonemes) {
    delete phoneme.Offset;
    delete phoneme.Duration;
  }
  return body;
}

/** A judge answer with no spoken word at all, so the assessment carries no syllable. */
function azureWithoutWords(): unknown {
  const body = structuredClone(readFixture("azure-zh-cn.json")) as { NBest: { Words: unknown[] }[] };
  body.NBest[0]!.Words = [];
  return body;
}

/** A curve's voiced values; asserts the curve is voiced enough and glides in the given direction. */
function assertGlide(curve: readonly (number | null)[], direction: "rising" | "falling", label: string): number[] {
  const values = voiced(curve);
  assert.ok(values.length >= 10, `${label} is voiced`);
  assert.ok(direction === "rising" ? values[0]! < values.at(-1)! : values[0]! > values.at(-1)!, `${label} is ${direction}`);
  return values;
}

test("the ToneP judge with a TTS reference saves per-syllable learner and reference curves from each clip's own contour and bounds", async () => {
  const result = assertOk(await gradeZh(TONEP, { tonePerfectKey: "tp-key" }));
  assert.equal(result.pitch?.mode, "syllables");
  if (result.pitch?.mode !== "syllables") return;
  assert.deepEqual(result.pitch.syllables.map(syllable => syllable.pinyin), ["nǐ", "hǎo"]);
  const ni = result.pitch.syllables[0]!;
  const hao = result.pitch.syllables[1]!;
  // The learner rises through nǐ and falls through hǎo.
  assertGlide(ni.learner, "rising", "the learner's nǐ");
  assertGlide(hao.learner, "falling", "the learner's hǎo");
  // The reference clip has its own contour and its own syllable bounds (0.28-0.62 s, 0.62-0.97 s).
  assert.ok(ni.reference, "nǐ has a reference curve");
  assert.ok(hao.reference, "hǎo has a reference curve");
  assert.ok(Math.abs(ni.reference.length - 34) <= 1, "the reference nǐ follows the reference timings");
  assert.ok(Math.abs(hao.reference.length - 35) <= 1, "the reference hǎo follows the reference timings");
  const referenceNi = assertGlide(ni.reference, "falling", "the reference nǐ");
  const referenceHao = assertGlide(hao.reference, "rising", "the reference hǎo");
  assert.ok(referenceNi.every(value => value >= 0), "the reference nǐ is not below its clip median");
  assert.ok(referenceHao.every(value => value < 0), "the reference hǎo is below its clip median");
});

const BAD_BOUNDS: { name: string; bounds: [number, number][] }[] = [
  { name: "an extra syllable", bounds: [[0.02, 0.224], [0.224, 0.661], [0.661, 0.9]] },
  { name: "a missing syllable", bounds: [[0.02, 0.661]] },
  { name: "a zero-length syllable", bounds: [[0.224, 0.224], [0.224, 0.661]] },
  { name: "syllables out of order", bounds: [[0.224, 0.661], [0.02, 0.224]] },
];

for (const { name, bounds } of BAD_BOUNDS) {
  test(`a learner assessment with ${name} saves a phrase overlay`, async () => {
    const result = assertOk(await gradeZh({ ...TONEP, judgeBody: toneperfectWithBounds(bounds) }, { tonePerfectKey: "tp-key" }));
    assert.equal(result.pitch?.mode, "phrase");
    if (result.pitch?.mode !== "phrase") return;
    assert.ok(voiced(result.pitch.learner).length > 0, "the phrase overlay keeps the whole learner curve");
    assert.ok(result.pitch.reference && voiced(result.pitch.reference).length > 0, "and the whole reference curve");
  });
}

test("the timings of a stored or fresh reference are accepted only when complete and ordered", () => {
  const valid = [{ start: 0.28, end: 0.62 }, { start: 0.62, end: 0.97 }];
  assert.deepEqual(acceptTimings(valid, "你好", "zh-CN"), valid);
  assert.equal(acceptTimings(null, "你好", "zh-CN"), null);
  assert.equal(acceptTimings([...valid, { start: 0.97, end: 1 }], "你好", "zh-CN"), null, "an extra syllable");
  assert.equal(acceptTimings(valid.slice(0, 1), "你好", "zh-CN"), null, "a missing syllable");
  assert.equal(acceptTimings([{ start: 0.5, end: 0.5 }, { start: 0.5, end: 0.97 }], "你好", "zh-CN"), null, "a zero-length syllable");
  assert.equal(acceptTimings([valid[1]!, valid[0]!], "你好", "zh-CN"), null, "syllables out of order");
  assert.equal(acceptTimings([{ start: 0.28, end: Number.NaN }, valid[1]!], "你好", "zh-CN"), null, "a non-finite bound");
});

test("a cached reference timings file with the wrong syllable count draws no reference rows", async () => {
  const dataDirectory = tempDirectory();
  const settings = { key: "azure-key", region: "westus", targetLanguage: "zh-CN", tonePerfectKey: "tp-key" };
  const recording = Buffer.from(learnerWav()).toString("base64");
  const first = backendFixture(dataDirectory, TONEP);
  await first.call("save-settings", settings);
  assertOk(await first.grade(gradingContext({ text: "你好", language: "zh-CN" }, recording)));
  const cacheDirectory = path.join(dataDirectory, "reference-audio");
  const sidecars = fs.readdirSync(cacheDirectory).filter(name => name.endsWith(".timings.json"));
  assert.equal(sidecars.length, 1, "the first grade cached the reference timings");
  const stale = [{ start: 0.28, end: 0.5 }, { start: 0.5, end: 0.7 }, { start: 0.7, end: 0.97 }];
  fs.writeFileSync(path.join(cacheDirectory, sidecars[0]!), JSON.stringify({ timings: stale }));
  const second = backendFixture(dataDirectory, TONEP);
  await second.call("save-settings", settings);
  const result = assertOk(await second.grade(gradingContext({ text: "你好", language: "zh-CN" }, recording)));
  assert.equal(result.pitch?.mode, "syllables");
  if (result.pitch?.mode !== "syllables") return;
  assert.ok(result.pitch.syllables.every(syllable => !("reference" in syllable)), "the stale timings are not used");
});

test("an English drill saves no pitch and makes no reference request", async () => {
  const backend = backendFixture(tempDirectory(), { judge: "azure", referenceTts: { status: 200 }, judgeBody: readFixture("azure-en-us.json") });
  await backend.call("save-settings", { key: "azure-key", region: "westus", targetLanguage: "en-US" });
  const result = assertOk(await backend.grade(gradingContext({ text: "think", language: "en-US" }, Buffer.from(learnerWav()).toString("base64"))));
  assert.equal("pitch" in result, false);
  assert.equal(backend.ttsRequests(), 0, "no reference clip is requested for a non-Mandarin drill");
});

test("a drill stopped during the learner assessment saves no pitch and requests no reference", async () => {
  const controller = new AbortController();
  const backend = backendFixture(tempDirectory(), { judge: "azure", referenceTts: { status: 200 }, onJudgeCall: () => controller.abort() });
  await backend.call("save-settings", { key: "azure-key", region: "westus", targetLanguage: "zh-CN" });
  const result = assertOk(await backend.grade(gradingContext({ text: "你好", language: "zh-CN" }, Buffer.from(learnerWav()).toString("base64"), controller.signal)));
  assert.equal("pitch" in result, false);
  assert.equal(backend.ttsRequests(), 0, "a stopped drill starts no reference request");
});

test("stopping grading aborts a stalled reference assessment", { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  const assessing = Promise.withResolvers<void>();
  const backend = backendFixture(tempDirectory(), {
    judge: "azure",
    referenceTts: { status: 200 },
    onJudgeCall: (call, signal) => {
      if (call < 2) return undefined;
      assessing.resolve();
      // The stalled reference assessment only settles when its request signal aborts.
      const stalled = Promise.withResolvers<void>();
      signal?.addEventListener("abort", () => stalled.reject(new Error("aborted")), { once: true });
      return stalled.promise;
    },
  });
  await backend.call("save-settings", { key: "azure-key", region: "westus", targetLanguage: "zh-CN" });
  const pending = backend.grade(gradingContext({ text: "你好", language: "zh-CN" }, Buffer.from(learnerWav()).toString("base64"), controller.signal));
  await assessing.promise;
  controller.abort();
  const result = assertOk(await pending);
  assert.equal(result.pitch?.mode, "syllables");
  if (result.pitch?.mode !== "syllables") return;
  assert.ok(result.pitch.syllables.every(syllable => !("reference" in syllable)), "the aborted reference assessment leaves learner curves only");
});

test("the Azure judge on the live-recorded fixture with a reference also saves per-syllable curves", async () => {
  const result = assertOk(await gradeZh(AZURE, {}));
  assert.equal(result.pitch?.mode, "syllables");
  if (result.pitch?.mode !== "syllables") return;
  assert.equal(result.pitch.syllables.length, 2);
  assert.ok(result.pitch.syllables.every(syllable => syllable.reference !== undefined));
});

test("an Azure fixture without phoneme offsets falls back to a whole-phrase overlay", async () => {
  const result = assertOk(await gradeZh({ judge: "azure", referenceTts: { status: 200 }, judgeBody: azureWithoutOffsets() }, {}));
  // The live-recorded fixture without offsets: no learner timings, so the phrase mode wins.
  assert.equal(result.pitch?.mode, "phrase");
  if (result.pitch?.mode !== "phrase") return;
  assert.ok(Array.isArray(result.pitch.learner), "the phrase overlay has one whole-phrase learner curve");
  assert.ok(Array.isArray(result.pitch.reference), "the phrase overlay has one whole-phrase reference curve");
});

const REFERENCE_MISSING_CASES: { name: string; hosts: Hosts; settings: Record<string, unknown> }[] = [
  { name: "no Azure TTS key", hosts: { judge: "toneperfect", referenceTts: "missing-key" }, settings: { tonePerfectKey: "tp-key", azureSpeechKey: "" } },
  { name: "a failing TTS stub", hosts: { judge: "toneperfect", referenceTts: { status: 500 } }, settings: { tonePerfectKey: "tp-key" } },
  { name: "a cold cache with the reference assessment erroring", hosts: { judge: "toneperfect", referenceTts: { status: 200 }, referenceAssessmentFails: true }, settings: { tonePerfectKey: "tp-key" } },
];

for (const { name, hosts, settings } of REFERENCE_MISSING_CASES) {
  test(`reference missing (${name}) saves learner curves only`, async () => {
    const result = assertOk(await gradeZh(hosts, settings));
    assert.equal(result.pitch?.mode, "syllables");
    if (result.pitch?.mode !== "syllables") return;
    assert.ok(result.pitch.syllables.every(syllable => !("reference" in syllable)), "no reference key");
    assert.ok(result.pitch.syllables.every(syllable => syllable.learner.length > 0), "the learner curves survive without a reference");
  });
}

test("a learner assessment without timings saves a phrase overlay with a learner curve only", async () => {
  const result = assertOk(await gradeZh(
    { judge: "toneperfect", referenceTts: "missing-key", judgeBody: withoutTimings("toneperfect-zh-cn.json") },
    { tonePerfectKey: "tp-key" },
  ));
  assert.equal(result.pitch?.mode, "phrase");
  if (result.pitch?.mode !== "phrase") return;
  assert.ok(Array.isArray(result.pitch.learner), "the phrase overlay has a learner curve");
  assert.equal(result.pitch.reference, undefined);
});

test("a silence-only learner clip saves all-null learner curves and no reference", async () => {
  const result = assertOk(await gradeZh(TONEP, { tonePerfectKey: "tp-key" }, encodeWav16kMono(new Float32Array(16_000), 16_000)));
  assert.equal(result.pitch?.mode, "syllables");
  if (result.pitch?.mode !== "syllables") return;
  assert.ok(result.pitch.syllables.every(syllable => syllable.learner.every(value => value === null)), "only null frames");
});

test("a non-PCM clip saves an unavailable overlay with unchanged word scores", async () => {
  const notPcm = new Uint8Array(Buffer.from("this is not a wav file"));
  const result = assertOk(await gradeZh(TONEP, { tonePerfectKey: "tp-key" }, notPcm));
  assert.equal(result.pitch?.mode, "unavailable");
  if (result.pitch?.mode !== "unavailable") return;
  assert.ok(result.pitch.reason.length > 0);
  const baseline = assertOk(await gradeZh(TONEP, { tonePerfectKey: "tp-key" }));
  assert.deepEqual(result.words, baseline.words, "the word scores are unchanged");
});

test("an unavailable judge saves the existing unavailable result with no pitch", async () => {
  const result = await gradeZh({ judge: "azure", referenceTts: { status: 200 }, judgeUnavailable: true }, {});
  assert.equal(result.status, "unavailable");
  assert.equal("pitch" in result, false);
});

function mountResult(result: ReadAloudResult): { document: Document; container: HTMLElement } {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  document.body.append(container);
  mountReadAloudResult(container, { result: result as unknown as Record<string, unknown> } as never);
  return { document, container };
}

test("the syllables overlay renders one svg per syllable with a label, a learner polyline, and a reference polyline", async () => {
  const result = assertOk(await gradeZh(TONEP, { tonePerfectKey: "tp-key" }));
  const { container } = mountResult(result);
  const charts = container.querySelectorAll(".lh-coach-pitch__chart");
  assert.equal(charts.length, 2);
  assert.match(container.textContent ?? "", /nǐ/);
  assert.match(container.textContent ?? "", /hǎo/);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__learner").length, 2);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__reference").length, 2);
});

test("the phrase overlay renders exactly one svg", async () => {
  const result = assertOk(await gradeZh({ judge: "toneperfect", referenceTts: { status: 200 }, judgeBody: withoutTimings("toneperfect-zh-cn.json") }, { tonePerfectKey: "tp-key" }));
  const { container } = mountResult(result);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__chart svg").length, 1);
});

test("an all-null curve renders 'no pitch detected' and no polyline", async () => {
  const result = assertOk(await gradeZh({ judge: "toneperfect", referenceTts: "missing-key" }, { tonePerfectKey: "tp-key" }, encodeWav16kMono(new Float32Array(16_000), 16_000)));
  const { container } = mountResult(result);
  assert.match(container.textContent ?? "", /no pitch detected/);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__learner").length, 0);
});

test("an unavailable overlay renders its reason as a note", async () => {
  const result = assertOk(await gradeZh(TONEP, { tonePerfectKey: "tp-key" }, new Uint8Array(Buffer.from("not a wav"))));
  const { container } = mountResult(result);
  const note = container.querySelector(".lh-coach-pitch__note");
  assert.ok(note, "the reason is rendered as a note");
});

test("a silent learner with a voiced reference still shows 'no pitch detected'", async () => {
  const result = assertOk(await gradeZh(TONEP, { tonePerfectKey: "tp-key" }, encodeWav16kMono(new Float32Array(16_000), 16_000)));
  const { container } = mountResult(result);
  const message = container.querySelector("svg text");
  assert.ok(message, "the silence message is a positioned svg text element");
  assert.match(message.textContent ?? "", /no pitch detected/);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__learner").length, 0, "a silent learner draws no learner line");
});

test("an undecodable reference clip keeps the learner curves", async () => {
  const result = assertOk(await gradeZh({ judge: "toneperfect", referenceTts: { status: 200, body: "malformed" } }, { tonePerfectKey: "tp-key" }));
  assert.equal(result.pitch?.mode, "syllables");
  if (result.pitch?.mode !== "syllables") return;
  assert.ok(result.pitch.syllables.every(syllable => syllable.learner.length > 0), "the learner curves survive");
  assert.ok(result.pitch.syllables.every(syllable => !("reference" in syllable)), "the undecodable reference is dropped");
});

test("stopping grading aborts the stalled reference request", { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  const backend = backendFixture(tempDirectory(), { judge: "toneperfect", referenceTts: { status: 200, body: "stall" } });
  await backend.call("save-settings", { key: "azure-key", region: "westus", targetLanguage: "zh-CN", tonePerfectKey: "tp-key" });
  const pending = backend.grade(gradingContext({ text: "你好", language: "zh-CN" }, Buffer.from(learnerWav()).toString("base64"), controller.signal));
  await backend.ttsStarted;
  controller.abort();
  assert.ok(backend.ttsSignal()?.aborted, "the reference request carries the grading signal");
  const result = await pending;
  assert.equal(result.status, "ok", "the grading settles once the reference request is aborted");
});

test("text without dictionary pinyin has no syllable timings", () => {
  const assessment = { status: "ok", words: [], syllables: [], scores: { accuracy: 1 } } as AssessmentResult;
  assert.equal(alignedSyllableTimings(assessment, "!!!", "zh-CN"), null);
  assert.equal(acceptTimings([], "!!!", "zh-CN"), null);
});

test("a drill without dictionary pinyin saves a phrase overlay", async () => {
  const result = assertOk(await gradeZh({ judge: "azure", referenceTts: { status: 500 }, judgeBody: azureWithoutWords() }, {}, learnerWav(), "!!!"));
  assert.equal(result.pitch?.mode, "phrase");
  if (result.pitch?.mode !== "phrase") return;
  assert.ok(result.pitch.learner.length > 0, "the phrase overlay keeps the learner curve");
});

test("a null gap and an isolated frame render as separate visible segments", async () => {
  const result = {
    status: "ok",
    version: 1,
    words: [],
    pitch: { mode: "syllables", syllables: [{ pinyin: "nǐ", learner: [1, 2, null, null, -1] }] },
  } as unknown as ReadAloudResult;
  const { container } = mountResult(result);
  const group = container.querySelector(".lh-coach-pitch__learner");
  assert.ok(group, "the learner curve is drawn");
  const segments = Array.from(group.children);
  assert.equal(segments.length, 2, "each voiced run is its own segment");
  const lines = segments.filter(segment => segment.hasAttribute("points"));
  const dots = segments.filter(segment => segment.hasAttribute("r"));
  assert.equal(lines.length, 1, "the voiced run before the gap is one line");
  assert.equal((lines[0]!.getAttribute("points") ?? "").split(" ").length, 2, "the line stops at the gap");
  assert.equal(dots.length, 1, "the isolated frame is drawn");
  assert.ok(Number(dots[0]!.getAttribute("r")) > 0, "the isolated frame is visible");
});

test("a reference-missing result renders learner charts without reference lines", async () => {
  const result = assertOk(await gradeZh({ judge: "toneperfect", referenceTts: { status: 500 } }, { tonePerfectKey: "tp-key" }));
  const { container } = mountResult(result);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__chart").length, 2);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__learner").length, 2);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__reference").length, 0);
});

test("the Azure result renders a learner and a reference line per syllable", async () => {
  const result = assertOk(await gradeZh(AZURE, {}));
  const { container } = mountResult(result);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__chart").length, 2);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__learner").length, 2);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__reference").length, 2);
});

test("a learner-only phrase result renders one chart with one learner line", async () => {
  const result = assertOk(await gradeZh({ judge: "toneperfect", referenceTts: { status: 500 }, judgeBody: withoutTimings("toneperfect-zh-cn.json") }, { tonePerfectKey: "tp-key" }));
  const { container } = mountResult(result);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__chart svg").length, 1);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__learner").length, 1);
  assert.equal(container.querySelectorAll(".lh-coach-pitch__reference").length, 0);
});

test("an unavailable judge result renders no pitch charts", async () => {
  const result = await gradeZh({ judge: "azure", referenceTts: { status: 200 }, judgeUnavailable: true }, {});
  const { container } = mountResult(result);
  assert.equal(container.querySelectorAll(".lh-coach-pitch").length, 0);
  assert.match(container.textContent ?? "", /could not finish/);
});

test("the same clip is decoded into its curve once", () => {
  assert.strictEqual(pitchCurve(REFERENCE_WAV), pitchCurve(Uint8Array.from(REFERENCE_WAV)));
});

test("a graded zh-CN drill sends the model the clip reference and a pitch marker, never audio or curves", async () => {
  const backend = backendFixture(tempDirectory(), TONEP);
  await backend.call("save-settings", { key: "azure-key", region: "westus", targetLanguage: "zh-CN", tonePerfectKey: "tp-key" });
  const wavBase64 = Buffer.from(learnerWav()).toString("base64");
  const { ref } = await backend.call("save-clip", { wavBase64 }) as { ref: string };
  const result = assertOk(await backend.gradeSaved(gradingContext({ text: "你好", language: "zh-CN" }, ref)));
  assert.equal(result.pitch?.mode, "stored");
  const sent = JSON.stringify({ answer: { recording: ref }, grading: { result } });
  assert.ok(!sent.includes("learner") && !sent.includes(wavBase64.slice(0, 200)), "no curves and no audio");
  assert.ok(sent.length < 5000, `${sent.length} characters`);
  assert.equal(result.words[0]!.syllables?.length, 2, "the tutor still sees the syllable scores");
});

test("an empty Azure key makes no reference request", async () => {
  const backend = backendFixture(tempDirectory(), { judge: "toneperfect", referenceTts: { status: 500 } });
  await backend.call("save-settings", { region: "westus", targetLanguage: "zh-CN", tonePerfectKey: "tp-key" });
  const result = assertOk(await backend.grade(gradingContext({ text: "你好", language: "zh-CN" }, Buffer.from(learnerWav()).toString("base64"))));
  assert.equal(backend.ttsRequests(), 0, "no reference request without an Azure key");
  assert.equal(result.pitch?.mode, "syllables");
});
