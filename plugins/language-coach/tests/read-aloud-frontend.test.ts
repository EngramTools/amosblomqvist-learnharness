import assert from "node:assert/strict";
import { mock, test } from "node:test";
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
    ui: { mountMarkdown(element: HTMLElement, content: { text: string }) { element.textContent = content.text; return { update() {}, dispose() {} }; } },
    call: async () => ({ configured: false, region: "", targetLanguage: "en-US", firstLanguage: "en" }),
    onNotification() {
      return () => {};
    },
    registerQuestionRenderer(value: Renderer) {
      if (value.id === "read-aloud") renderer = value;
      return () => { if (value.id === "read-aloud") renderer = undefined; };
    },
    registerProblemRenderer() {
      return () => {};
    },
    registerSettings() {
      return () => {};
    },
    registerAction() {
      return () => {};
    },
    placeAction() {
      return () => {};
    },
    registerView() {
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
  /** The WAVs handed to save-clip, in order; the editor publishes `clip:<index>`. */
  const saved: string[] = [];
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
  } as unknown as PluginQuestionEditorProps, async (_operation, input) => ({ ref: `clip:${saved.push((input as { wavBase64: string }).wavBase64) - 1}` }));
  return { document, container, handle, changes, controller, saved, button: container.querySelector("button")! };
}

test("the editor adopts a retained recording and publishes it ready on mount", () => {
  const f = editorFixture({ status: "ready", value: { recording: "Zm9v" } });
  const last = f.changes.at(-1);
  assert.equal(last?.status, "ready");
  assert.equal((last?.value as { recording?: string })?.recording, "Zm9v");
  f.controller.abort();
  f.handle.dispose();
});

test("a ready answer without a recording keeps the adopted clip", () => {
  const f = editorFixture({ status: "ready", value: { recording: "Zm9v" } });
  f.handle.update({ answer: { status: "ready", value: {} }, active: true });
  assert.equal(f.button.textContent, "Record again", "the ready answer did not clear the existing clip");
  assert.match(f.container.textContent ?? "", /The recording is ready/);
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

// --- read-aloud editor: a real recording lifecycle over a fake Web Audio graph ---

type FakeProcessor = { onaudioprocess: ((event: unknown) => void) | null; connect(): void; disconnect(): void };

async function settle(): Promise<void> {
  for (let round = 0; round < 3; round++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

/** A microphone and audio graph that record what the editor does to them. */
function installCapture(options: { getUserMedia?: () => Promise<MediaStream>; sourceFails?: boolean } = {}) {
  const trackStops: string[] = [];
  const contexts: { closed: boolean }[] = [];
  const processors: FakeProcessor[] = [];
  let permissionRequests = 0;
  const stream = { getTracks: () => [{ stop: () => trackStops.push("track") }] } as unknown as MediaStream;
  class FakeAudioContext {
    sampleRate = 16_000;
    state = "running";
    destination = {};
    closed = false;
    constructor() { contexts.push(this); }
    resume() { return Promise.resolve(); }
    createMediaStreamSource() {
      if (options.sourceFails) throw new Error("The microphone source could not be created.");
      return { connect() {}, disconnect() {} };
    }
    createScriptProcessor() {
      const processor: FakeProcessor = { onaudioprocess: null, connect() {}, disconnect() {} };
      processors.push(processor);
      return processor;
    }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    close() { this.closed = true; return Promise.resolve(); }
  }
  const audioContext = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  Object.defineProperty(globalThis, "AudioContext", { value: FakeAudioContext, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: () => { permissionRequests += 1; return options.getUserMedia ? options.getUserMedia() : Promise.resolve(stream); } } },
  });
  return {
    trackStops: () => trackStops.length,
    contexts,
    permissionRequests: () => permissionRequests,
    /** Deliver one captured audio block, as the browser would while recording. */
    speak(samples: number) {
      const block = new Float32Array(samples).fill(0.25);
      processors.at(-1)!.onaudioprocess!({ inputBuffer: { getChannelData: () => block } });
    },
    restore() {
      Object.defineProperty(globalThis, "AudioContext", audioContext ?? { value: undefined, configurable: true, writable: true });
    },
  };
}

function buttonLabelled(container: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find(item => item.textContent === label);
  assert.ok(found, `the ${label} button is rendered`);
  return found as HTMLButtonElement;
}

function wavSamples(base64: string): number {
  const bytes = Buffer.from(base64, "base64");
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "RIFF");
  return (bytes.length - 44) / 2;
}

test("record, speak, stop: the clip has samples and is published ready", async () => {
  const capture = installCapture();
  try {
    const f = editorFixture({ status: "empty" });
    buttonLabelled(f.container, "Record").click();
    await settle();
    assert.equal(buttonLabelled(f.container, "Stop").disabled, false, "Stop is enabled while recording");
    assert.equal(buttonLabelled(f.container, "Record").disabled, true);
    assert.match(f.container.textContent ?? "", /Recording/);
    assert.equal(f.changes.filter(change => change.status === "ready").length, 0, "nothing is published before stop");
    capture.speak(800);
    buttonLabelled(f.container, "Stop").click();
    await settle();
    const last = f.changes.at(-1);
    assert.equal(last?.status, "ready");
    assert.equal((last?.value as { recording: string }).recording, "clip:0", "only the reference is published");
    assert.equal(wavSamples(f.saved[0]!), 800, "the clip holds the captured samples");
    assert.equal(capture.trackStops() > 0, true, "the microphone is released");
    assert.equal(capture.contexts[0]?.closed, true);
    assert.equal(buttonLabelled(f.container, "Record again").disabled, false);
    assert.equal(buttonLabelled(f.container, "Stop").disabled, true);
    assert.match(f.container.textContent ?? "", /recording is ready/);
    f.controller.abort();
    f.handle.dispose();
  } finally {
    capture.restore();
  }
});

test("the 30 second limit finishes the clip without pressing Stop", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const capture = installCapture();
  try {
    const f = editorFixture({ status: "empty" });
    buttonLabelled(f.container, "Record").click();
    await settle();
    capture.speak(400);
    mock.timers.tick(30_000);
    await settle();
    const last = f.changes.at(-1);
    assert.equal(last?.status, "ready");
    assert.equal(wavSamples(f.saved[0]!), 400);
    f.controller.abort();
    f.handle.dispose();
  } finally {
    mock.timers.reset();
    capture.restore();
  }
});

test("a second click while microphone permission is pending asks for the microphone once", async () => {
  const gate = Promise.withResolvers<MediaStream>();
  const capture = installCapture({ getUserMedia: () => gate.promise });
  try {
    const f = editorFixture({ status: "empty" });
    const record = buttonLabelled(f.container, "Record");
    record.click();
    assert.equal(record.disabled, true, "Record is disabled while permission is pending");
    record.click();
    f.handle.update({ answer: { status: "empty" }, active: true });
    assert.equal(record.disabled, true, "an update from the host does not re-enable it");
    record.click();
    assert.equal(capture.permissionRequests(), 1);
    gate.resolve({ getTracks: () => [{ stop() {} }] } as unknown as MediaStream);
    await settle();
    f.controller.abort();
    f.handle.dispose();
  } finally {
    capture.restore();
  }
});

test("disposing while recording stops the recorder, the tracks and the audio context", async () => {
  const capture = installCapture();
  try {
    const f = editorFixture({ status: "empty" });
    buttonLabelled(f.container, "Record").click();
    await settle();
    capture.speak(100);
    f.controller.abort();
    f.handle.dispose();
    await settle();
    assert.equal(capture.trackStops() > 0, true, "the tracks are stopped");
    assert.equal(capture.contexts[0]?.closed, true, "the audio context is closed");
    assert.equal(f.changes.filter(change => change.status === "ready").length, 0, "a disposed editor publishes nothing");
  } finally {
    capture.restore();
  }
});

test("a capture that fails after the microphone opened stops the tracks and reports it", async () => {
  const capture = installCapture({ sourceFails: true });
  try {
    const f = editorFixture({ status: "empty" });
    buttonLabelled(f.container, "Record").click();
    await settle();
    assert.equal(capture.trackStops(), 1, "the failed capture released the microphone");
    assert.match(f.container.textContent ?? "", /microphone source could not be created/);
    assert.equal(buttonLabelled(f.container, "Record").disabled, false, "the learner can try again");
    assert.equal(f.changes.filter(change => change.status === "ready").length, 0);
    f.controller.abort();
    f.handle.dispose();
  } finally {
    capture.restore();
  }
});

test("a recording adopted on mount shows the ready status and Record again", () => {
  const f = editorFixture({ status: "ready", value: { recording: "Zm9v" } });
  assert.match(f.container.textContent ?? "", /recording is ready/);
  assert.equal(f.container.textContent?.includes("Record yourself"), false);
  assert.equal(buttonLabelled(f.container, "Record again").disabled, false);
  assert.equal(buttonLabelled(f.container, "Stop").disabled, true);
  f.controller.abort();
  f.handle.dispose();
});

// --- read-aloud question presentation ---

for (const payload of [
  { text: "Think about the weather.", language: "en-US" },
  { text: "你好，我是学生。", language: "zh-CN" },
] satisfies ReadAloudPayload[]) {
  test(`the question card shows the ${payload.language} drill text with the teacher's prompt`, () => {
    const f = fixture();
    assert.equal(typeof f.renderer.mountQuestion, "function", "the plugin registers its own question presentation");
    const container = f.document.createElement("div");
    f.document.body.append(container);
    const controller = new AbortController();
    const dispose = f.renderer.mountQuestion!(container, mountContext(controller.signal, payload));
    const target = container.querySelector(".lh-coach-read-aloud-question__text");
    assert.equal(target?.textContent, payload.text);
    assert.equal(target?.getAttribute("lang"), payload.language);
    assert.match(container.textContent ?? "", /Read this aloud/);
    assert.match(container.textContent ?? "", /Read this aloud\./, "the teacher's prompt is shown too");
    controller.abort();
    assert.equal(container.querySelector(".lh-coach-read-aloud-question") === null, true, "abort removes the card");
    if (typeof dispose === "function") dispose();
    f.cleanup();
  });
}

test("the drill text is set as text, never parsed as markup", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  f.renderer.mountQuestion!(container, mountContext(controller.signal, { text: "<b>think</b>", language: "en-US" }));
  assert.equal(container.querySelector(".lh-coach-read-aloud-question__text b"), null);
  assert.equal(container.querySelector(".lh-coach-read-aloud-question__text")?.textContent, "<b>think</b>");
  controller.abort();
  f.cleanup();
});

test("a sound heard as another is marked in words and as low, even at a high score", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const phonemes = [{ phoneme: "θ", score: 88, heard: "s" }, { phoneme: "ɪ", score: 97, heard: "ɪ" }];
  f.renderer.mountAnswered!(container, {
    ...mountContext(new AbortController().signal, { text: "think", language: "en-US" }),
    answer: { recording: "Zml4dHVyZQ==" },
    grading: { result: { ...GRADED_THINK, words: [{ word: "think", score: 97, phonemes }] } as unknown as JsonValue },
  });
  const sounds = container.querySelector(".lh-coach-read-aloud__sounds");
  assert.match(sounds?.textContent ?? "", /θ 88 \(heard s\) wrong sound · ɪ 97$/);
  assert.equal(sounds?.getAttribute("data-low"), "true");
  f.cleanup();
});
