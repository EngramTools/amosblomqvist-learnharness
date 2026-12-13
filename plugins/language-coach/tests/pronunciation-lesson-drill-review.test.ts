import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import type {
  PluginBackendContext,
  PluginFrontendContext,
  PluginQuestionMountContext,
  PluginQuestionRenderer,
} from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { activate as activateFrontend } from "../src/main.ts";
import type { PronunciationLessonPayload } from "../src/pronunciation-lesson-contract.ts";
import { ReviewStore } from "../src/review-store.ts";
import { reviewKey } from "../src/weak-sounds.ts";
import { encodeWav16kMono } from "../src/wav-encoder.ts";
import { installCapture, settle, type Capture } from "./support/fake-capture.ts";

type LessonRenderer = PluginQuestionRenderer<PronunciationLessonPayload, { done: true }>;
type Handler = (input: unknown) => unknown | Promise<unknown>;
type StoredEntry = { id: string; example: string; weakDrills: number };
type FrontendFixture = { renderer: LessonRenderer; cleanup: () => void };

const START = Date.UTC(2026, 0, 1, 12);

/** Azure's detailed shape for "think": every phoneme is present so read-aloud grading can pair them. */
const EN_AZURE = {
  RecognitionStatus: "Success",
  NBest: [{
    AccuracyScore: 70,
    FluencyScore: 90,
    CompletenessScore: 100,
    Words: [{
      Word: "think",
      AccuracyScore: 70,
      Phonemes: [
        { Phoneme: "θ", AccuracyScore: 42, NBestPhonemes: [{ Phoneme: "s", Score: 71 }, { Phoneme: "θ", Score: 42 }] },
        { Phoneme: "ɪ", AccuracyScore: 90 },
        { Phoneme: "ŋ", AccuracyScore: 88 },
        { Phoneme: "k", AccuracyScore: 92 },
      ],
    }],
  }],
};

/** Azure's zh-CN SAPI shape for 麻: the syllable arrives as "ma 2" and scores weak. */
const ZH_AZURE = {
  RecognitionStatus: "Success",
  NBest: [{
    AccuracyScore: 45,
    FluencyScore: 90,
    CompletenessScore: 100,
    Words: [{
      Word: "麻",
      AccuracyScore: 45,
      ErrorType: "None",
      Phonemes: [{ Phoneme: "ma 2", AccuracyScore: 20 }],
    }],
  }],
};

function createBackend(directory: string) {
  const handlers = new Map<string, Handler>();
  const cleanup = activateBackend({
    dataDirectory: directory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: Handler) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType() { return () => {}; },
    registerProblemType() { return () => {}; },
    registerInstructions() { return () => {}; },
    registerTools() { return () => {}; },
  } as unknown as PluginBackendContext, {
    now: () => START,
    judge: {
      fetch: async input => {
        const locale = new URL(String(input)).searchParams.get("language");
        return Response.json(locale === "zh-CN" ? ZH_AZURE : EN_AZURE);
      },
    },
  });
  const call = async (operation: string, input?: unknown) => {
    const handler = handlers.get(operation);
    if (!handler) throw new Error(`Missing handler ${operation}`);
    return handler(input);
  };
  return { call, cleanup };
}

function createFrontend(document: Document, call: (operation: string, input?: unknown) => Promise<unknown>): FrontendFixture {
  let renderer: LessonRenderer | undefined;
  const cleanup = activateFrontend({
    call,
    ui: {
      mountMarkdown(element: HTMLElement, content: { text: string }) {
        element.textContent = content.text;
        return { update() {}, dispose() {} };
      },
      openSurface(props: { content: (container: HTMLElement, signal: AbortSignal) => void }) {
        const container = document.createElement("div");
        props.content(container, new AbortController().signal);
        document.body.append(container);
        return { update() {}, dispose() {} };
      },
    },
    onNotification() { return () => {}; },
    registerQuestionRenderer(value: LessonRenderer) {
      if (value.id === "pronunciation-lesson") renderer = value;
      return () => {};
    },
    registerSettings() { return () => {}; },
    registerProblemRenderer() { return () => {}; },
    registerAction() { return () => {}; },
    placeAction() { return () => {}; },
    registerView() { return () => {}; },
  } as unknown as PluginFrontendContext);
  assert.ok(renderer, "the lesson renderer registers");
  return { renderer, cleanup };
}

function mountContext(signal: AbortSignal, payload: PronunciationLessonPayload): PluginQuestionMountContext<PronunciationLessonPayload> {
  return {
    input: { question: "Contrast /θ/ and /s/.", type: "check", nodeId: "node-1", payload },
    chatId: "chat-1",
    questionId: "question-1",
    contractVersion: 1,
    variant: "teach",
    signal,
  };
}

function buttonLabelled(root: ParentNode, label: string): HTMLButtonElement {
  const found = Array.from(root.querySelectorAll("button")).find(item => item.textContent === label);
  assert.ok(found, `the ${label} button is rendered`);
  return found as HTMLButtonElement;
}

/** Press Drill this, record one clip and stop: the card's real drill action. */
async function drillOnce(document: Document, capture: Capture, drill: HTMLButtonElement): Promise<string> {
  drill.click();
  const surfaces = document.querySelectorAll<HTMLElement>(".lh-coach-lesson-drill");
  const surface = surfaces[surfaces.length - 1];
  assert.ok(surface, "the drill surface opens");
  const word = surface.querySelector(".lh-coach-lesson-drill__text")?.textContent ?? "";
  buttonLabelled(surface, "Record").click();
  await settle();
  capture.speak(800);
  buttonLabelled(surface, "Stop").click();
  await settle();
  return word;
}

function storedEntries(directory: string): StoredEntry[] {
  const parsed = JSON.parse(fs.readFileSync(path.join(directory, "review-items.json"), "utf8")) as { entries: StoredEntry[] };
  return parsed.entries;
}

const CASES = [
  { locale: "en-US", payload: { language: "en-US", contrast: "th-s" }, word: "think", kind: "phoneme", sound: "θ" },
  { locale: "zh-CN", payload: { language: "zh-CN", contrast: "tone-2-3" }, word: "麻", kind: "syllable", sound: "má" },
] as const;

for (const drillCase of CASES) {
  test(`a lesson-card drill in ${drillCase.locale} records the weak sound under the read-aloud key`, async () => {
    const capture = installCapture();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-lesson-drill-review-"));
    const backend = createBackend(directory);
    let frontend: FrontendFixture | undefined;
    const controller = new AbortController();
    try {
      await backend.call("save-settings", { key: "azure-key", region: "westus" });
      const { document } = parseHTML("<!doctype html><html><body></body></html>");
      frontend = createFrontend(document, backend.call);
      const container = document.createElement("div");
      document.body.append(container);
      frontend.renderer.mountQuestion!(container, mountContext(controller.signal, drillCase.payload));
      await settle();
      const drill = container.querySelector<HTMLButtonElement>(".lh-coach-lesson__drill");
      assert.ok(drill, "the card renders its Drill this action");

      assert.equal(await drillOnce(document, capture, drill), drillCase.word);
      assert.deepEqual(
        storedEntries(directory).map(entry => [entry.id, entry.example, entry.weakDrills]),
        [[reviewKey(drillCase.locale, drillCase.kind, drillCase.sound), drillCase.word, 1]],
        "one card drill stores the weak sound exactly as a read-aloud drill would",
      );

      assert.equal(await drillOnce(document, capture, drill), drillCase.word);
      const item = ReviewStore.load(directory).find(drillCase.locale, drillCase.kind, drillCase.sound);
      assert.ok(item, "the second weak card drill creates the review item Practice reads");
      assert.equal(item.example, drillCase.word);
    } finally {
      controller.abort();
      frontend?.cleanup();
      backend.cleanup();
      capture.restore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("the settings provider test still assesses without feeding weak-sound review", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-lesson-drill-review-"));
  const backend = createBackend(directory);
  try {
    await backend.call("save-settings", { key: "azure-key", region: "westus" });
    const wav = encodeWav16kMono(new Float32Array(800), 16_000);
    const assessed = await backend.call("assess-pronunciation", {
      wavBase64: Buffer.from(wav).toString("base64"),
      referenceText: "think",
      locale: "en-US",
    }) as { status: string };
    assert.equal(assessed.status, "ok");
    assert.equal(fs.existsSync(path.join(directory, "review-items.json")), false, "a provider test is not a learning drill");
  } finally {
    backend.cleanup();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
