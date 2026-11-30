import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import type { JsonValue, PluginFrontendContext, PluginQuestionMountContext, PluginQuestionRenderer } from "learnharness-plugin-api";
import { activate } from "../src/main.ts";
import type { ReadAloudAnswer, ReadAloudPayload, ReadAloudResult } from "../src/read-aloud-contract.ts";

type Renderer = PluginQuestionRenderer<ReadAloudPayload, ReadAloudAnswer>;

/** The exact result the backend grading test saved for "think" with θ heard as s. */
const GRADED_THINK: ReadAloudResult = {
  status: "ok",
  version: 1,
  words: [{
    word: "think",
    score: 55,
    phonemes: [
      { phoneme: "θ", score: 20, heard: "s" },
      { phoneme: "ɪ", score: 90, heard: "ɪ" },
      { phoneme: "ŋ", score: 90, heard: "ŋ" },
      { phoneme: "k", score: 90, heard: "k" },
    ],
  }],
};

function fixture() {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  let renderer: Renderer | undefined;
  const cleanup = activate({
    ui: { mountMarkdown() { return { update() {}, dispose() {} }; } },
    call: async () => ({ configured: false, region: "", targetLanguage: "en-US", firstLanguage: "en" }),
    onNotification() {
      return () => {};
    },
    registerQuestionRenderer(value: Renderer) {
      renderer = value;
      return () => { renderer = undefined; };
    },
    registerSettings() {
      return () => {};
    },
  } as unknown as PluginFrontendContext);
  return { document, renderer: renderer!, cleanup };
}

function mountContext(signal: AbortSignal, payload: ReadAloudPayload): PluginQuestionMountContext<ReadAloudPayload> {
  return {
    input: { question: "Read this aloud.", type: "check", nodeId: "node-1", payload },
    chatId: "chat-1",
    questionId: "question-1",
    contractVersion: 1,
    variant: "teach",
    signal,
  };
}

test("the answered card shows the graded think row with the low θ and the heard /s/", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  const dispose = f.renderer.mountAnswered!(container, {
    ...mountContext(controller.signal, { text: "think", language: "en-US" }),
    answer: { recording: "Zml4dHVyZQ==" },
    grading: { result: GRADED_THINK as unknown as JsonValue },
  });
  const row = container.querySelector('[data-word="think"]');
  assert.ok(row, "the think row renders");
  assert.equal(row?.getAttribute("data-score"), "55");
  const sounds = row?.querySelector(".lh-coach-read-aloud__sounds");
  assert.match(sounds?.textContent ?? "", /θ 20 \(heard s\)/);
  assert.match(sounds?.textContent ?? "", /ŋ 90/);
  assert.equal(container.textContent?.includes("no dictionary pronunciation"), false);
  controller.abort();
  assert.equal(container.querySelector('[data-word="think"]') === null, true);
  if (typeof dispose === "function") dispose();
  f.cleanup();
});

test("a no-dictionary word and an unavailable grading both render readable rows", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  f.renderer.mountAnswered!(container, {
    ...mountContext(controller.signal, { text: "qqzzvv", language: "en-US" }),
    answer: { recording: "Zml4dHVyZQ==" },
    grading: { result: { status: "ok", words: [{ word: "qqzzvv", score: 60, noDictionaryPronunciation: true }] } as unknown as JsonValue },
  });
  const row = container.querySelector('[data-word="qqzzvv"]');
  assert.match(row?.textContent ?? "", /no dictionary pronunciation/);

  const unavailable = f.document.createElement("div");
  f.document.body.append(unavailable);
  f.renderer.mountAnswered!(unavailable, {
    ...mountContext(controller.signal, { text: "think", language: "en-US" }),
    answer: { recording: "Zml4dHVyZQ==" },
    grading: { result: { status: "unavailable", reason: "Azure pronunciation assessment could not be reached." } as unknown as JsonValue },
  });
  assert.match(unavailable.textContent ?? "", /Your recording was saved/);
  assert.match(unavailable.textContent ?? "", /Azure pronunciation assessment could not be reached\./);
  assert.equal(unavailable.querySelector('[data-score]') === null, true, "an unavailable result shows no score");
  controller.abort();
  f.cleanup();
});

test("Mandarin results show tone-marked pinyin per syllable", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  f.renderer.mountAnswered!(container, {
    ...mountContext(controller.signal, { text: "你好", language: "zh-CN" }),
    answer: { recording: "Zml4dHVyZQ==" },
    grading: { result: { status: "ok", words: [{ word: "你好", score: 70, syllables: [{ syllable: "1", pinyin: "nǐ", score: 85 }, { syllable: "2", pinyin: "hǎo", score: 60 }] }] } as unknown as JsonValue },
  });
  const row = container.querySelector('[data-word="你好"]');
  assert.match(row?.textContent ?? "", /nǐ 85 · hǎo 60/);
  controller.abort();
  f.cleanup();
});

// --- read-aloud editor ---

import { mountReadAloudEditor } from "../src/read-aloud-editor.ts";
import type { PluginQuestionAnswerState, PluginQuestionEditorProps } from "learnharness-plugin-api";

type EditorChanges = { status: string; value?: unknown }[];

function stubMicrophone(getUserMedia: () => Promise<MediaStream>) {
  const stopped: string[] = [];
  const track = { stop: () => stopped.push("track") } as unknown as MediaStreamTrack;
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => stream } },
  });
  return { stopped: () => stopped.length };
}

function editorFixture(answer: PluginQuestionAnswerState, active = true) {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  document.body.append(container);
  const changes: EditorChanges = [];
  const controller = new AbortController();
  const handle = mountReadAloudEditor(container, {
    input: { question: "Read this aloud.", type: "check", nodeId: "node-1", payload: { text: "think", language: "en-US" } },
    chatId: "chat-1",
    questionId: "question-1",
    contractVersion: 1,
    variant: "teach",
    signal: controller.signal,
    active,
    answer,
    onChange: (state: PluginQuestionAnswerState) => changes.push(state as { status: string }),
  } as unknown as PluginQuestionEditorProps);
  return { document, container, handle, changes, controller, button: container.querySelector("button")! };
}

test("the editor adopts a retained recording and publishes it ready on mount", () => {
  const f = editorFixture({ status: "ready", value: { recording: "Zm9v" } });
  const last = f.changes.at(-1);
  assert.equal(last?.status, "ready");
  assert.equal((last?.value as { recording?: string })?.recording, "Zm9v");
  f.controller.abort();
  f.handle.dispose();
});

test("an inactive editor cannot start recording", () => {
  const mic = stubMicrophone(() => new Promise(() => {}));
  const f = editorFixture({ status: "empty" }, false);
  assert.equal(f.button.disabled, true);
  f.button.click();
  assert.equal(f.changes.at(-1)?.status, "empty", "no empty publication from a gated click");
  f.controller.abort();
  f.handle.dispose();
  assert.equal(mic.stopped(), 0, "no microphone was opened");
});

test("disposing while microphone permission is pending stops the tracks and never publishes", async () => {
  const track = { stop: () => {} } as unknown as MediaStreamTrack;
  const stopped: string[] = [];
  track.stop = () => stopped.push("track");
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  const { promise: micReady, resolve: release } = Promise.withResolvers<void>();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: () => micReady.then(() => stream) } },
  });
  const f = editorFixture({ status: "empty" });
  f.button.click();
  f.handle.dispose();
  f.controller.abort();
  release();
  await micReady;
  // One extra microtask turn so the editor's continuation after `await getUserMedia` has run.
  await Promise.resolve();
  assert.deepEqual(stopped, ["track"], "the pending microphone stream is released after disposal");
  assert.equal(f.changes.filter(change => change.status === "ready").length, 0, "no ready publication after disposal");
});

test("starting a re-record unpublishes the previous clip", () => {
  stubMicrophone(() => new Promise(() => {}));
  const f = editorFixture({ status: "ready", value: { recording: "Zm9v" } });
  assert.equal(f.changes.at(-1)?.status, "ready");
  f.button.click();
  assert.equal(f.changes.at(-1)?.status, "empty", "the stale clip is no longer the answer during capture");
  f.controller.abort();
  f.handle.dispose();
});
