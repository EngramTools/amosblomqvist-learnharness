import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { parseHTML } from "linkedom";
import type { PluginBackendContext, PluginFrontendContext, PluginQuestionRenderer } from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { activate as activateFrontend } from "../src/main.ts";
import { mountReadAloudResult } from "../src/read-aloud-result-view.ts";
import { stubSpeechServer } from "./support/http-stub.ts";
import { buildFixtureDist, tempFolder } from "./support/vocab-fixture.ts";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });

const AUDIO = Buffer.from("RIFFfake-audio");
const RESULT = { status: "ok", version: 1, words: [{ word: "周末", score: 90 }, { word: "你好吗", score: 80 }, { word: "水", score: 70 }] };

/** Polls until the condition holds, so a busy host only slows the test down; fails after a bounded wait. */
async function waitFor(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

type SetupOptions = { withKey?: boolean; playAudio?: (source: string) => Promise<void>; audioDelayMs?: number };

async function setup(directory: string, { withKey = true, playAudio, audioDelayMs = 0 }: SetupOptions = {}) {
  const stub = await stubSpeechServer((_request, response) => {
    setTimeout(() => { response.writeHead(200, { "content-type": "audio/mpeg" }); response.end(AUDIO); }, audioDelayMs);
  });
  const handlers = new Map<string, (input: unknown) => unknown>();
  const ctx = {
    directory, dataDirectory: tempFolder("wc-data-", temporary), signal: new AbortController().signal, events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown) { handlers.set(name, handler); return () => {}; },
    registerQuestionType: () => () => {}, registerProblemType: () => () => {}, registerInstructions: () => () => {}, registerTools: () => () => {},
  } as unknown as PluginBackendContext;
  activateBackend(ctx, { referenceTts: { endpointBase: stub.host } });
  const call = async (name: string, input?: unknown) => handlers.get(name)!(input);
  if (withKey) await call("save-settings", { key: "azure-key", region: "westus", targetLanguage: "zh-CN", firstLanguage: "en" });
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  let renderer: PluginQuestionRenderer | undefined;
  const played: string[] = [];
  activateFrontend({
    ui: {}, call,
    onNotification: () => () => {},
    registerQuestionRenderer(value: PluginQuestionRenderer) { if (value.id === "read-aloud") renderer = value; return () => {}; },
    registerProblemRenderer: () => () => {},
    registerSettings: () => () => {},
    registerAction: () => () => {},
    placeAction: () => () => {},
    registerView: () => () => {},
  } as unknown as PluginFrontendContext, { playAudio: playAudio ?? (async source => { played.push(source); }) });
  const container = document.createElement("div");
  document.body.append(container);
  const view = new AbortController();
  const cleanup = renderer!.mountAnswered!(container, {
    input: { question: "Read", type: "check", nodeId: "n", payload: { text: "周末 你好吗 水", language: "zh-CN" } },
    grading: { result: RESULT }, signal: view.signal,
  } as never) as () => void;
  const tap = async (word: string) => {
    (container.querySelector(`button[data-word="${word}"]`) as HTMLElement).click();
    const card = () => container.querySelector(".lh-coach-word-card");
    await waitFor(() => !card() || card()!.childElementCount > 0, `the ${word} card to settle`);
  };
  return { container, stub, played, tap, view, cleanup };
}

const playButton = (container: HTMLElement) => container.querySelector(".lh-coach-word-card__play") as HTMLButtonElement | null;

test("tapping a word shows its card and Play sends the word to the TTS stub", async () => {
  const { container, stub, played, tap } = await setup(await buildFixtureDist(temporary));
  try {
    await tap("周末");
    for (const text of ["zhōumò", "weekend", "HSK 3"]) assert.ok(container.textContent!.includes(text), text);
    (container.querySelector(".lh-coach-word-card__play") as HTMLElement).click();
    await waitFor(() => played.length === 1 && !playButton(container)!.disabled, "playback to finish");
    assert.equal(stub.requests.length, 1);
    assert.ok(stub.requests[0]!.body.toString("utf8").includes("周末"));
    assert.equal(played.length, 1);
    assert.ok(played[0]!.startsWith("data:audio/"));
    assert.deepEqual(Buffer.from(played[0]!.split(",")[1]!, "base64"), AUDIO);
    await tap("周末");
    assert.ok(container.querySelector(".lh-coach-word-card") === null, "card collapsed");
    await tap("你好吗");
    assert.ok(container.textContent!.includes("no dictionary entry"));
    assert.ok(container.querySelector(".lh-coach-word-card__play") === null, "no Play button for a word without an entry");
  } finally { await stub.close(); }
});

test("Play without a saved key shows the reason and calls nothing", async () => {
  const { container, stub, played, tap } = await setup(await buildFixtureDist(temporary), { withKey: false });
  try {
    await tap("周末");
    (container.querySelector(".lh-coach-word-card__play") as HTMLElement).click();
    await waitFor(() => container.textContent!.includes("Add an Azure Speech key"), "the missing-key reason");
    assert.ok(container.textContent!.includes("Add an Azure Speech key in Language coach settings."));
    assert.equal(stub.requests.length, 0);
    assert.equal(played.length, 0);
    assert.equal(playButton(container)?.disabled, true);
  } finally { await stub.close(); }
});

test("a truncated vocabulary shows that it is unreadable", async () => {
  const dist = await buildFixtureDist(temporary);
  const file = path.join(dist, "vocab", "zh-CN.json");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").slice(0, 20));
  const { container, stub, tap } = await setup(dist);
  try {
    await tap("周末");
    assert.ok(container.textContent!.includes("vocabulary data is unreadable"));
    assert.equal(playButton(container)?.disabled, true);
  } finally { await stub.close(); }
});

test("disposing the answered view before reference audio arrives aborts the open card and plays nothing", async () => {
  const dist = await buildFixtureDist(temporary);
  const disposals: [string, (view: { view: AbortController; cleanup: () => void }) => void][] = [
    ["renderer signal", view => view.view.abort()],
    ["cleanup", view => view.cleanup()],
  ];
  for (const [how, dispose] of disposals) {
    const view = await setup(dist, { audioDelayMs: 100 });
    try {
      await view.tap("周末");
      playButton(view.container)!.click();
      await waitFor(() => view.stub.requests.length === 1, "the TTS request");
      dispose(view);
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.equal(view.stub.requests.length, 1, how);
      assert.equal(view.played.length, 0, how);
      assert.ok(view.container.querySelector(".lh-coach-word-card") === null, "card collapsed");
    } finally { await view.stub.close(); }
  }
});

test("a failed playback re-enables Play and a retry plays", async () => {
  const played: string[] = [];
  let attempts = 0;
  const playAudio = async (source: string) => {
    attempts++;
    if (attempts === 1) throw new Error("playback was blocked");
    played.push(source);
  };
  const { container, stub, tap } = await setup(await buildFixtureDist(temporary), { playAudio });
  try {
    await tap("周末");
    playButton(container)!.click();
    await waitFor(() => container.textContent!.includes("playback was blocked") && !playButton(container)!.disabled, "the failed playback");
    assert.ok(container.textContent!.includes("playback was blocked"));
    assert.equal(playButton(container)!.disabled, false);
    playButton(container)!.click();
    await waitFor(() => played.length === 1 && !playButton(container)!.disabled, "the retry to play");
    assert.equal(attempts, 2);
    assert.equal(played.length, 1);
    assert.equal(playButton(container)!.disabled, false);
  } finally { await stub.close(); }
});

test("a card shows only the first three glosses, joined by semicolons", async () => {
  const { container, stub, tap } = await setup(await buildFixtureDist(temporary));
  try {
    await tap("水");
    assert.equal(container.querySelector(".lh-coach-word-card__glosses")!.textContent, "water; river; liquid");
  } finally { await stub.close(); }
});

test("the word button reports its expanded state and names the card", async () => {
  const { container, stub, tap } = await setup(await buildFixtureDist(temporary));
  try {
    const button = () => container.querySelector(".lh-coach-read-aloud__word-button") as HTMLElement;
    assert.equal(button().getAttribute("aria-expanded"), "false");
    await tap("周末");
    assert.equal(button().getAttribute("aria-expanded"), "true");
    const card = container.querySelector(".lh-coach-read-aloud__word-card") as HTMLElement;
    assert.ok(card.id, "card has an id");
    assert.equal(button().getAttribute("aria-controls"), card.id);
    await tap("周末");
    assert.ok(container.querySelector(".lh-coach-word-card") === null, "card collapsed");
    assert.equal(button().getAttribute("aria-expanded"), "false");
  } finally { await stub.close(); }
});

test("without the third argument rows are not buttons", () => {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  mountReadAloudResult(container, { result: RESULT } as never);
  assert.equal(container.querySelectorAll("button").length, 0);
  assert.equal(container.querySelectorAll("li").length, 3);
});
