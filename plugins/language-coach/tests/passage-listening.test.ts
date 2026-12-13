import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { parseHTML } from "linkedom";
import type {
  JsonValue,
  PluginBackendContext,
  PluginFrontendContext,
  PluginInstructions,
  PluginQuestionMountContext,
  PluginQuestionRenderer,
  PluginQuestionTypeDefinition,
  PluginTools,
} from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { activate as activateFrontend } from "../src/main.ts";
import { LearnerStore } from "../src/learner-store.ts";
import type { PassageAnswer, PassagePayload, PassageQuestion } from "../src/passage-contract.ts";
import { nextPassageMode, type PassageHistoryEntry } from "../src/passage-mode.ts";
import type { ReferenceTtsRuntime } from "../src/reference-tts.ts";
import { PASSAGE_EN_VOCAB, PASSAGE_ZH_GLOSSES, PASSAGE_ZH_VOCAB } from "./fixtures/passage-vocab.ts";
import { sendJson, stubSpeechServer, type StubServer } from "./support/http-stub.ts";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });

const entry = (mode: string, score: number, at = 0): PassageHistoryEntry => ({ mode, score, at });
const alternating = (count: number) => Array.from({ length: count }, (_, i) => entry(i % 2 === 0 ? "listen-first" : "read-first", 1, i));

test("fewer than 6 passages alternate, starting with listen-first", () => {
  const expected = ["listen-first", "read-first", "listen-first", "read-first", "listen-first", "read-first"];
  for (let count = 0; count < 6; count++) assert.equal(nextPassageMode(alternating(count)), expected[count], `after ${count}`);
});

test("from 6 passages the weaker mode is chosen", () => {
  const history = (readScore: number, listenScore: number) => [
    ...Array.from({ length: 3 }, (_, i) => entry("read-first", readScore, i)),
    ...Array.from({ length: 3 }, (_, i) => entry("listen-first", listenScore, 3 + i)),
  ];
  assert.equal(nextPassageMode(history(0.9, 0.6)), "listen-first");
  assert.equal(nextPassageMode(history(0.6, 0.9)), "read-first");
  assert.equal(nextPassageMode(history(0.8, 0.8)), "read-first", "a tie is the opposite of the last passage (listen-first)");
  assert.equal(nextPassageMode([...history(0.8, 0.8), entry("read-first", 0.8, 9)]), "listen-first");
  assert.equal(nextPassageMode(Array.from({ length: 6 }, (_, i) => entry("read-first", 1, i))), "listen-first");
  assert.equal(nextPassageMode(Array.from({ length: 6 }, (_, i) => entry("listen-first", 1, i))), "read-first");
});

test("only the last 6 passages of each mode count", () => {
  const history = [
    entry("listen-first", 0, 0),
    ...Array.from({ length: 6 }, (_, i) => entry("listen-first", 1, 1 + i)),
    ...Array.from({ length: 6 }, (_, i) => entry("read-first", 0.9, 7 + i)),
  ];
  assert.equal(nextPassageMode(history), "read-first", "the old 0 is outside the window, so listening (1) beats reading (0.9)");
  const sixth = [
    entry("listen-first", 0, 0),
    ...Array.from({ length: 5 }, (_, i) => entry("listen-first", 1, 1 + i)),
    ...Array.from({ length: 6 }, (_, i) => entry("read-first", 0.9, 6 + i)),
  ];
  assert.equal(nextPassageMode(sixth), "listen-first", "the 0 is the 6th listen-first score, so listening (0.833) is weaker than reading (0.9)");
});

const QUESTIONS: PassageQuestion[] = [
  { question: "Where does the ferry go?", options: ["North", "South", "East", "West"], correctIndex: 0 },
  { question: "What waits in the harbor?", options: ["The boat", "The ferry", "The cargo", "The deck"], correctIndex: 1 },
  { question: "Who boards the ferry?", options: ["Nobody", "The crew", "Ana", "The deck"], correctIndex: 2 },
];
const PASSAGE_TEXT = Array(114).fill("water").concat(["ferry", "ferry", "harbor", "harbor", "cargo", "cargo"]).join(" ");

function payload(mode: PassagePayload["mode"], text = PASSAGE_TEXT): PassagePayload {
  return { language: "en-US", text, plannedWords: ["ferry", "harbor", "cargo"], names: [], questions: QUESTIONS, mode };
}

type Fixture = {
  call: (name: string, input?: unknown) => Promise<unknown>;
  passage: PluginQuestionTypeDefinition;
  tools: PluginTools[];
  dataDirectory: string;
  document: Document;
  renderer: PluginQuestionRenderer<PassagePayload, PassageAnswer>;
  played: string[];
  cleanup: () => void;
};

function fixture(referenceTts: ReferenceTtsRuntime = {}): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "passage-listening-"));
  temporary.push(root);
  const directory = path.join(root, "plugin");
  const vocab = path.join(directory, "vocab");
  fs.mkdirSync(vocab, { recursive: true });
  fs.writeFileSync(path.join(vocab, "en-US.json"), JSON.stringify(PASSAGE_EN_VOCAB));
  fs.writeFileSync(path.join(vocab, "zh-CN.json"), JSON.stringify(PASSAGE_ZH_VOCAB));
  fs.writeFileSync(path.join(vocab, "zh-CN-glosses.json"), JSON.stringify(PASSAGE_ZH_GLOSSES));
  const dataDirectory = path.join(root, "data");
  fs.mkdirSync(dataDirectory, { recursive: true });
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  const tools: PluginTools[] = [];
  let passage: PluginQuestionTypeDefinition | undefined;
  const backendCleanup = activateBackend({
    directory,
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType(value: PluginQuestionTypeDefinition) {
      if (value.id === "graded-passage") passage = value;
      return () => {};
    },
    registerProblemType: () => () => {},
    registerInstructions: (_value: PluginInstructions) => () => {},
    registerTools(value: PluginTools) {
      tools.push(value);
      return () => {};
    },
  } as unknown as PluginBackendContext, { referenceTts });
  const call = async (name: string, input?: unknown) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Missing handler ${name}`);
    return handler(input);
  };
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  let renderer: PluginQuestionRenderer<PassagePayload, PassageAnswer> | undefined;
  const played: string[] = [];
  const frontendCleanup = activateFrontend({
    call,
    ui: {},
    onNotification: () => () => {},
    registerQuestionRenderer(value: PluginQuestionRenderer<PassagePayload, PassageAnswer>) {
      if (value.id === "graded-passage") renderer = value;
      return () => {};
    },
    registerProblemRenderer: () => () => {},
    registerSettings: () => () => {},
    registerAction: () => () => {},
    placeAction: () => () => {},
    registerView: () => () => {},
  } as unknown as PluginFrontendContext, { playAudio: async source => { played.push(source); } });
  return {
    call,
    get passage() { assert.ok(passage); return passage; },
    tools,
    dataDirectory,
    document,
    get renderer() { assert.ok(renderer); return renderer; },
    played,
    cleanup() { frontendCleanup(); backendCleanup(); },
  };
}

const validate = (f: Fixture, input: PassagePayload) =>
  f.passage.validateQuestion!({ input: { question: "q", type: "check", nodeId: "n", payload: input } } as never);

async function profileMode(f: Fixture): Promise<unknown> {
  const tool = f.tools.flatMap(contribution => contribution.create({} as never)).find(item => item.name === "learner_profile");
  assert.ok(tool);
  const result = await tool.execute("id", {});
  return (result.details as { nextPassageMode: string }).nextPassageMode;
}

test("the scheduler gates graded-passage and learner_profile; no Azure key schedules read-first", async () => {
  const f = fixture();
  try {
    await f.call("save-learner-profile", { locale: "en-US", workingLevel: 2 });
    assert.equal(await profileMode(f), "read-first", "no key saved: listen-first cannot play");
    assert.deepEqual(validate(f, payload("listen-first")), ["The next passage must be read-first (scheduled by the plugin)."]);
    assert.equal(validate(f, payload("read-first")), undefined);

    await f.call("save-settings", { key: "k" });
    assert.equal(await profileMode(f), "read-first", "a key without a region cannot play");
    assert.deepEqual(validate(f, payload("listen-first")), ["The next passage must be read-first (scheduled by the plugin)."]);

    await f.call("save-settings", { region: "eastus" });
    assert.equal(await profileMode(f), "listen-first");
    assert.deepEqual(validate(f, payload("read-first")), ["The next passage must be listen-first (scheduled by the plugin)."]);
    assert.equal(validate(f, payload("listen-first")), undefined);
  } finally {
    f.cleanup();
  }
});

test("grading a listen-first passage records listen-first, the scheduler's input", async () => {
  const f = fixture();
  try {
    await f.call("save-learner-profile", { locale: "en-US", workingLevel: 2 });
    await f.call("save-settings", { key: "k", region: "eastus" });
    const input = payload("listen-first");
    f.passage.gradeAnswer!({
      input: { question: "q", type: "check", nodeId: "n", payload: input },
      answer: { choices: [0, 1, 2] },
      signal: new AbortController().signal,
    } as never);
    assert.deepEqual(LearnerStore.load(f.dataDirectory).passages("en-US").map(passage => passage.mode), ["listen-first"]);
  } finally {
    f.cleanup();
  }
});

async function speechServer(status = 200, delayMs = 0): Promise<StubServer> {
  return stubSpeechServer((_request, response) => {
    const send = () => {
      if (status !== 200) return sendJson(response, status, { error: "boom" });
      response.writeHead(200, { "content-type": "audio/mpeg" });
      response.end(Buffer.from([1, 2, 3, 4]));
    };
    if (delayMs) setTimeout(send, delayMs); else send();
  });
}

test("get-passage-audio escapes the text, caches per voice and never caches failures", async () => {
  const server = await speechServer();
  const f = fixture({ endpointBase: server.host });
  try {
    assert.deepEqual(await f.call("get-passage-audio", { language: "zh-CN", text: "你好" }), { status: "unavailable", reason: "Add an Azure Speech key in Language coach settings." });
    await f.call("save-settings", { key: "k" });
    assert.deepEqual(await f.call("get-passage-audio", { language: "zh-CN", text: "你好" }), { status: "unavailable", reason: "Add an Azure Speech region in Language coach settings." });
    assert.equal(server.requests.length, 0);
    await f.call("save-settings", { region: "eastus" });

    const text = "你好 & <好> 吗";
    const first = await f.call("get-passage-audio", { language: "zh-CN", text }) as { status: string; audioBase64: string };
    assert.equal(first.status, "ok");
    assert.ok(first.audioBase64);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0]!.headers["x-microsoft-outputformat"], "audio-24khz-48kbitrate-mono-mp3");
    assert.ok(fs.readdirSync(path.join(f.dataDirectory, "passage-audio")).length > 0, "cached under passage-audio");
    const body = server.requests[0]!.body.toString();
    assert.match(body, /你好 &amp; &lt;好&gt; 吗/);
    assert.match(body, /zh-CN-XiaoxiaoNeural/);
    await f.call("get-passage-audio", { language: "zh-CN", text });
    assert.equal(server.requests.length, 1, "a repeat is served from the cache");
    await f.call("save-settings", { zhVoice: "zh-CN-YunxiNeural" });
    await f.call("get-passage-audio", { language: "zh-CN", text });
    assert.equal(server.requests.length, 2, "another voice is another entry");

    const longest = await f.call("get-passage-audio", { language: "zh-CN", text: "好".repeat(2000) }) as { status: string };
    assert.equal(longest.status, "ok", "exactly 2,000 characters still plays");
    assert.equal(server.requests.length, 3);
    const long = await f.call("get-passage-audio", { language: "zh-CN", text: "好".repeat(2001) }) as { status: string };
    assert.equal(long.status, "unavailable");
    assert.equal(server.requests.length, 3);
  } finally {
    f.cleanup();
    await server.close();
  }
});

test("a server error and a timeout are unavailable, name the passage audio and are not cached", async () => {
  const cases = [
    [500, 0, undefined, "Azure passage audio failed (500)."],
    [200, 300, 50, "Azure passage audio timed out."],
  ] as const;
  for (const [status, delay, timeoutMs, reason] of cases) {
    const server = await speechServer(status, delay);
    const f = fixture({ endpointBase: server.host, timeoutMs });
    try {
      await f.call("save-settings", { key: "k", region: "eastus" });
      for (let attempt = 1; attempt <= 2; attempt++) {
        const result = await f.call("get-passage-audio", { language: "en-US", text: "Hello." });
        assert.deepEqual(result, { status: "unavailable", reason });
        assert.equal(server.requests.length, attempt, "the failure was not cached");
      }
    } finally {
      f.cleanup();
      await server.close();
    }
  }
});

test("passage audio waits 30 seconds by default before it times out", async t => {
  const signals: AbortSignal[] = [];
  const pendingFetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init!.signal!;
    signals.push(signal);
    signal.addEventListener("abort", () => reject(new Error("aborted")));
  })) as typeof fetch;
  const f = fixture({ fetch: pendingFetch });
  try {
    await f.call("save-settings", { key: "k", region: "eastus" });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const result = f.call("get-passage-audio", { language: "en-US", text: "Hello." });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signals.length, 1, "the request was sent");
    t.mock.timers.tick(29_999);
    assert.equal(signals[0]!.aborted, false, "still waiting just under 30 s");
    t.mock.timers.tick(1);
    assert.deepEqual(await result, { status: "unavailable", reason: "Azure passage audio timed out." });
  } finally {
    f.cleanup();
  }
});

function mountContext(signal: AbortSignal, input: PassagePayload): PluginQuestionMountContext<PassagePayload> {
  return { input: { question: "Read.", type: "check", nodeId: "n", payload: input }, chatId: "c", questionId: "q", contractVersion: 1, variant: "teach", signal };
}

test("a listen-first passage withholds its text until answered; Play requests audio only when pressed", async () => {
  const server = await speechServer();
  const f = fixture({ endpointBase: server.host });
  const controller = new AbortController();
  try {
    await f.call("save-settings", { key: "k", region: "eastus" });
    const input = payload("listen-first");
    const question = f.document.createElement("div");
    f.document.body.append(question);
    f.renderer.mountQuestion!(question, mountContext(controller.signal, input));
    const play = question.querySelector("button");
    assert.ok(play);
    assert.equal(f.document.body.textContent?.includes("ferry"), false, "the text is not in the DOM");
    assert.equal(server.requests.length, 0, "mounting requests nothing");
    play.dispatchEvent(new f.document.defaultView!.Event("click"));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(server.requests.length, 1);
    assert.equal(f.played.length, 1);

    const answered = f.document.createElement("div");
    f.document.body.append(answered);
    f.renderer.mountAnswered!(answered, {
      ...mountContext(controller.signal, input),
      answer: { choices: [0, 1, 2] },
      grading: { result: { status: "ok", version: 1, score: 1, correct: [true, true, true], plannedWords: ["ferry"] } as unknown as JsonValue },
    });
    const revealed = answered.querySelector(".lh-coach-passage__text");
    assert.ok(revealed, "the text appears after the answers");
    assert.equal(revealed.textContent?.includes("water"), true);
  } finally {
    controller.abort();
    f.cleanup();
    await server.close();
  }
});

test("a read-first passage shows its text at once and Play only after the answers; unavailable shows its reason", async () => {
  const f = fixture();
  const controller = new AbortController();
  try {
    const input = payload("read-first");
    const question = f.document.createElement("div");
    f.document.body.append(question);
    f.renderer.mountQuestion!(question, mountContext(controller.signal, input));
    assert.equal(question.textContent?.includes("ferry"), true);
    assert.equal(question.querySelector(".lh-coach-passage-play"), null, "Play waits for the answers");

    const answered = f.document.createElement("div");
    f.document.body.append(answered);
    f.renderer.mountAnswered!(answered, {
      ...mountContext(controller.signal, input),
      answer: { choices: [0, 1, 2] },
      grading: { result: { status: "ok", version: 1, score: 1, correct: [true, true, true], plannedWords: ["ferry"] } as unknown as JsonValue },
    });
    const play = answered.querySelector(".lh-coach-passage-play button");
    assert.ok(play);
    play.dispatchEvent(new f.document.defaultView!.Event("click"));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.match(answered.textContent ?? "", /Add an Azure Speech key/);
    assert.match(answered.textContent ?? "", /Score: 3 of 3/);
  } finally {
    controller.abort();
    f.cleanup();
  }
});
