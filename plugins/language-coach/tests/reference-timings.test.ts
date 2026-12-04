import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ServerResponse } from "node:http";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { activate, type LanguageCoachBackendOptions } from "../src/backend.ts";
import {
  referenceAudioKey,
  referenceTimingsFile,
  REFERENCE_AUDIO_FILE_EXTENSION,
} from "../src/reference-audio-cache.ts";
import { pronunciationFor } from "../src/pronunciation.ts";
import { REFERENCE_OUTPUT_FORMAT } from "../src/reference-tts.ts";
import { DEFAULT_ZH_VOICE } from "../src/voice-config.ts";
import { encodeWav16kMono } from "../src/wav-encoder.ts";
import { sendJson, stubSpeechServer, type StubRequest, type StubServer } from "./support/http-stub.ts";
import type { PluginBackendContext } from "learnharness-plugin-api";

const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));
const temporaryDirectories: string[] = [];
after(() => { for (const directory of temporaryDirectories) fs.rmSync(directory, { recursive: true, force: true }); });

const stubs: StubServer[] = [];
after(async () => { for (const stub of stubs) await stub.close(); });

const REFERENCE_WAV = encodeWav16kMono(new Float32Array(320), 16_000);
const TONEP_TIMINGS = [{ start: 0.02, end: 0.224 }, { start: 0.224, end: 0.661 }];
const AZURE_TIMINGS = [{ start: 0.05, end: 0.30 }, { start: 0.31, end: 0.78 }];

function readFixture(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(fixtureRoot, "fixtures", name), "utf8"));
}

function tempDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-timings-"));
  temporaryDirectories.push(directory);
  return directory;
}

type TimingsHosts = {
  referenceTts?: string;
  azure?: string;
  tonePerfect?: string;
  maxCacheEntries?: number;
};

type Backend = { call: (name: string, input?: unknown) => Promise<unknown>; cleanup: () => void };

function backendFixture(dataDirectory: string, hosts: TimingsHosts = {}): Backend {
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  const ctx = {
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType() { return () => {}; },
    registerInstructions() { return () => {}; },
  } as unknown as PluginBackendContext;
  const runtime: LanguageCoachBackendOptions = {};
  if (hosts.azure) runtime.judge = { endpointBase: hosts.azure };
  if (hosts.tonePerfect) runtime.tonePerfectJudge = { endpointBase: hosts.tonePerfect };
  if (hosts.referenceTts) {
    runtime.referenceTts = { endpointBase: hosts.referenceTts, maxCacheEntries: hosts.maxCacheEntries };
  }
  const cleanup = activate(ctx, runtime);
  return {
    cleanup,
    call: async (name, input) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Missing handler ${name}`);
      return handler(input);
    },
  };
}

async function stubTts(status = 200): Promise<StubServer> {
  const stub = await stubSpeechServer((_request, response) => {
    response.writeHead(status, { "content-type": "audio/wav" });
    response.end(status < 300 ? REFERENCE_WAV : "unavailable");
  });
  stubs.push(stub);
  return stub;
}

async function stubTonePerfect(respond: (request: StubRequest, response: ServerResponse) => void): Promise<StubServer> {
  const stub = await stubSpeechServer(respond);
  stubs.push(stub);
  return stub;
}

async function stubAzure(respond: (request: StubRequest, response: ServerResponse) => void): Promise<StubServer> {
  const stub = await stubSpeechServer(respond);
  stubs.push(stub);
  return stub;
}

type ReferenceReply = {
  status: string;
  timings?: { start: number; end: number }[] | null;
  audioBase64?: string;
  cached?: boolean;
  reason?: string;
};

async function saveZhCoach(backend: Backend, tonePerfectKey?: string): Promise<void> {
  await backend.call("save-settings", {
    key: "azure-key",
    region: "westus",
    targetLanguage: "zh-CN",
    ...(tonePerfectKey !== undefined ? { tonePerfectKey } : {}),
  });
}

function cacheKeyFor(text: string, voice = DEFAULT_ZH_VOICE): string {
  const pronunciation = pronunciationFor(text, "zh-CN");
  assert.equal(pronunciation.status, "ok");
  return referenceAudioKey({
    voice,
    text,
    pronunciation: pronunciation.value,
    outputFormat: REFERENCE_OUTPUT_FORMAT,
  });
}

function distinctPhrases(count: number): string[] {
  const phrases: string[] = [];
  for (let code = 0x4e00; phrases.length < count; code += 1) {
    const text = String.fromCodePoint(code);
    if (pronunciationFor(text, "zh-CN").status === "ok") phrases.push(text);
  }
  assert.equal(phrases.length, count);
  return phrases;
}

test("TonePerfect assesses a new 你好 reference once, caches timings, and hits both caches on repeat", async () => {
  const tts = await stubTts();
  const tonePerfect = await stubTonePerfect((_request, response) => sendJson(response, 200, readFixture("toneperfect-zh-cn.json")));
  const directory = tempDirectory();
  const backend = backendFixture(directory, { referenceTts: tts.host, tonePerfect: tonePerfect.host });
  await saveZhCoach(backend, "tp-key");

  const input = { text: "你好", locale: "zh-CN" as const };
  const first = await backend.call("get-reference-audio", input) as ReferenceReply;
  assert.equal(first.status, "ok");
  assert.deepEqual(first.timings, TONEP_TIMINGS);
  assert.equal(tonePerfect.requests.length, 1);
  assert.equal(tts.requests.length, 1);

  const second = await backend.call("get-reference-audio", input) as ReferenceReply;
  assert.deepEqual(second.timings, TONEP_TIMINGS);
  assert.equal(tonePerfect.requests.length, 1);
  assert.equal(tts.requests.length, 1);
  backend.cleanup();
});

test("Azure maps live SAPI phoneme offsets into cached reference timings for 你好", async () => {
  const tts = await stubTts();
  const azure = await stubAzure((_request, response) => sendJson(response, 200, readFixture("azure-zh-cn.json")));
  const directory = tempDirectory();
  const backend = backendFixture(directory, { referenceTts: tts.host, azure: azure.host });
  await saveZhCoach(backend);

  const reply = await backend.call("get-reference-audio", { text: "你好", locale: "zh-CN" }) as ReferenceReply;
  assert.equal(reply.status, "ok");
  assert.deepEqual(reply.timings, AZURE_TIMINGS);
  assert.equal(azure.requests.length, 1);

  const cached = await backend.call("get-reference-audio", { text: "你好", locale: "zh-CN" }) as ReferenceReply;
  assert.deepEqual(cached.timings, AZURE_TIMINGS);
  assert.equal(azure.requests.length, 1);
  backend.cleanup();
});

test("Azure timings without phoneme offsets are null, cached, and not reassessed", async () => {
  const body = readFixture("azure-zh-cn.json") as { NBest: { Words: { Phonemes: Record<string, unknown>[] }[] }[] };
  for (const phoneme of body.NBest[0]!.Words[0]!.Phonemes) {
    delete phoneme.Offset;
    delete phoneme.Duration;
  }
  const tts = await stubTts();
  const azure = await stubAzure((_request, response) => sendJson(response, 200, body));
  const directory = tempDirectory();
  const backend = backendFixture(directory, { referenceTts: tts.host, azure: azure.host });
  await saveZhCoach(backend);

  const first = await backend.call("get-reference-audio", { text: "你好", locale: "zh-CN" }) as ReferenceReply;
  assert.equal(first.status, "ok");
  assert.equal(first.timings, null);
  assert.equal(azure.requests.length, 1);

  const second = await backend.call("get-reference-audio", { text: "你好", locale: "zh-CN" }) as ReferenceReply;
  assert.equal(second.timings, null);
  assert.equal(azure.requests.length, 1);
  backend.cleanup();
});

test("a judge failure leaves timings unset, writes no sidecar, and reassesses on the next call", async () => {
  const tts = await stubTts();
  let assessCalls = 0;
  const azure = await stubAzure((_request, response) => {
    assessCalls += 1;
    if (assessCalls === 1) sendJson(response, 503, { error: "busy" });
    else sendJson(response, 200, readFixture("azure-zh-cn.json"));
  });
  const directory = tempDirectory();
  const backend = backendFixture(directory, { referenceTts: tts.host, azure: azure.host });
  await saveZhCoach(backend);

  const failed = await backend.call("get-reference-audio", { text: "你好", locale: "zh-CN" }) as ReferenceReply;
  assert.equal(failed.status, "ok");
  assert.equal(failed.timings, null);
  const key = cacheKeyFor("你好");
  assert.equal(fs.existsSync(referenceTimingsFile(path.join(directory, "reference-audio"), key, "azure")), false);

  const recovered = await backend.call("get-reference-audio", { text: "你好", locale: "zh-CN" }) as ReferenceReply;
  assert.deepEqual(recovered.timings, AZURE_TIMINGS);
  assert.equal(assessCalls, 2);
  assert.equal(tts.requests.length, 1);
  backend.cleanup();
});

test("a TTS failure returns unavailable audio with no timings and no assess request", async () => {
  const tts = await stubTts(503);
  const azure = await stubAzure((_request, response) => sendJson(response, 200, readFixture("azure-zh-cn.json")));
  const directory = tempDirectory();
  const backend = backendFixture(directory, { referenceTts: tts.host, azure: azure.host });
  await saveZhCoach(backend);

  const reply = await backend.call("get-reference-audio", { text: "你好", locale: "zh-CN" }) as ReferenceReply;
  assert.equal(reply.status, "unavailable");
  assert.equal("timings" in reply, false);
  assert.equal(azure.requests.length, 0);
  backend.cleanup();
});

test("switching judges reuses cached audio and reads each judge's timings sidecar", async () => {
  const tts = await stubTts();
  const tonePerfect = await stubTonePerfect((_request, response) => sendJson(response, 200, readFixture("toneperfect-zh-cn.json")));
  const azure = await stubAzure((_request, response) => sendJson(response, 200, readFixture("azure-zh-cn.json")));
  const directory = tempDirectory();
  const settingsPath = path.join(directory, "settings.json");
  const input = { text: "你好", locale: "zh-CN" as const };

  const toneBackend = backendFixture(directory, { referenceTts: tts.host, tonePerfect: tonePerfect.host, azure: azure.host });
  await saveZhCoach(toneBackend, "tp-key");
  const tonep = await toneBackend.call("get-reference-audio", input) as ReferenceReply;
  assert.deepEqual(tonep.timings, TONEP_TIMINGS);
  assert.equal(tts.requests.length, 1);
  assert.equal(tonePerfect.requests.length, 1);
  assert.equal(azure.requests.length, 0);
  toneBackend.cleanup();

  const disk = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
  delete disk.tonePerfectKey;
  fs.writeFileSync(settingsPath, JSON.stringify(disk) + "\n");

  const azureBackend = backendFixture(directory, { referenceTts: tts.host, azure: azure.host });
  const azureReply = await azureBackend.call("get-reference-audio", input) as ReferenceReply;
  assert.deepEqual(azureReply.timings, AZURE_TIMINGS);
  assert.equal(tts.requests.length, 1);
  assert.equal(azure.requests.length, 1);
  azureBackend.cleanup();

  fs.writeFileSync(settingsPath, JSON.stringify({ ...disk, tonePerfectKey: "tp-key" }) + "\n");
  const restored = backendFixture(directory, { referenceTts: tts.host, tonePerfect: tonePerfect.host, azure: azure.host });
  const back = await restored.call("get-reference-audio", input) as ReferenceReply;
  assert.deepEqual(back.timings, TONEP_TIMINGS);
  assert.equal(tonePerfect.requests.length, 1);
  restored.cleanup();
});

test("evicting the oldest reference entry removes its wav and timings sidecar", async () => {
  const tts = await stubTts();
  const azure = await stubAzure((_request, response) => sendJson(response, 200, readFixture("azure-zh-cn.json")));
  const directory = tempDirectory();
  const backend = backendFixture(directory, { referenceTts: tts.host, azure: azure.host, maxCacheEntries: 64 });
  await saveZhCoach(backend);

  const phrases = distinctPhrases(65);
  const cacheDirectory = path.join(directory, "reference-audio");
  const oldestKey = cacheKeyFor(phrases[0]!);

  for (const text of phrases) {
    const reply = await backend.call("get-reference-audio", { text, locale: "zh-CN" }) as ReferenceReply;
    assert.equal(reply.status, "ok");
  }

  assert.equal(fs.existsSync(path.join(cacheDirectory, `${oldestKey}.${REFERENCE_AUDIO_FILE_EXTENSION}`)), false);
  assert.equal(fs.existsSync(referenceTimingsFile(cacheDirectory, oldestKey, "azure")), false);

  const present = phrases.slice(-64).map(text => cacheKeyFor(text));
  for (const key of present) {
    assert.equal(fs.existsSync(path.join(cacheDirectory, `${key}.${REFERENCE_AUDIO_FILE_EXTENSION}`)), true);
    assert.equal(fs.existsSync(referenceTimingsFile(cacheDirectory, key, "azure")), true);
  }
  backend.cleanup();
});