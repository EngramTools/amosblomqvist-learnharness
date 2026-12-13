import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import type { JsonValue, PluginFrontendContext, PluginProblemEditorProps, PluginProblemRenderer } from "learnharness-plugin-api";
import { activate } from "../src/main.ts";
import type { ReadAloudAnswer } from "../src/read-aloud-contract.ts";
import type { SpokenReviewPayload } from "../src/spoken-review-contract.ts";

type Renderer = PluginProblemRenderer<SpokenReviewPayload, ReadAloudAnswer>;

const PAYLOAD: SpokenReviewPayload = { language: "en-US", kind: "phoneme", sound: "θ", text: "think" };

function fixture() {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  let renderer: Renderer | undefined;
  const cleanup = activate({
    ui: { mountMarkdown(element: HTMLElement, content: { text: string }) { element.textContent = content.text; return { update() {}, dispose() {} }; } },
    call: async () => ({ configured: false, region: "", targetLanguage: "en-US", firstLanguage: "en" }),
    onNotification() {
      return () => {};
    },
    registerQuestionRenderer() {
      return () => {};
    },
    registerProblemRenderer(value: Renderer) {
      if (value.id !== "spoken-review") return () => {};
      renderer = value;
      return () => { renderer = undefined; };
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

function editorProps(document: Document, submission: PluginProblemEditorProps<SpokenReviewPayload>["submission"], active: boolean) {
  const changes: unknown[] = [];
  const controller = new AbortController();
  const props: PluginProblemEditorProps<SpokenReviewPayload> = {
    input: { statement: "Read the word aloud.", mode: "recall", modelSolution: "Say θ.", payload: PAYLOAD },
    chatId: "chat-1",
    problemId: "problem-1",
    contractVersion: 1,
    signal: controller.signal,
    active,
    submission,
    onChange(state) { changes.push(state); },
  };
  return { props, changes, controller, container: document.createElement("div") };
}

test("the spoken-review problem editor adopts a saved recording and publishes it ready", () => {
  const f = fixture();
  const editor = editorProps(f.document, { status: "ready", value: { recording: "Zm9v" } }, true);
  f.document.body.append(editor.container);
  const handle = f.renderer.mountSubmissionEditor(editor.container, editor.props);
  assert.ok(!(handle instanceof Promise));
  const last = editor.changes.at(-1) as { status: string; value?: { recording?: string } };
  assert.equal(last?.status, "ready");
  assert.equal(last?.value?.recording, "Zm9v");
  assert.match(editor.container.textContent ?? "", /think/);
  assert.equal(editor.container.querySelector("button")?.disabled, false);
  handle.dispose();
  editor.controller.abort();
  f.cleanup();
});

test("the submitted spoken-review card renders the drill result and the FSRS rating", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  const observation = {
    result: {
      status: "ok",
      version: 1,
      words: [{ word: "think", score: 90, phonemes: [{ phoneme: "θ", score: 90, heard: "θ" }] }],
    },
    review: { itemId: "en-US:phoneme:θ", score: 90, rating: "Easy", due: Date.UTC(2026, 0, 10) },
  };
  const context = {
    input: { statement: "Read the word aloud.", mode: "recall" as const, modelSolution: "Say θ.", payload: PAYLOAD },
    chatId: "chat-1",
    problemId: "problem-1",
    contractVersion: 1,
    signal: controller.signal,
    submission: { recording: "Zm9v" },
    processing: { result: observation as unknown as JsonValue },
  };
  f.renderer.mountSubmitted!(container, context);
  assert.equal(container.querySelector('[data-word="think"]')?.getAttribute("data-score"), "90");
  assert.match(container.textContent ?? "", /Easy/);
  assert.match(container.textContent ?? "", /90/);
  controller.abort();
  f.cleanup();
});

test("a failed spoken-review processing shows the error without inventing a rating", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  f.renderer.mountSubmitted!(container, {
    input: { statement: "Read the word aloud.", mode: "recall", modelSolution: "Say θ.", payload: PAYLOAD },
    chatId: "chat-1",
    problemId: "problem-1",
    contractVersion: 1,
    signal: controller.signal,
    submission: { recording: "Zm9v" },
    processing: { error: "The pronunciation assessment could not be reached." },
  });
  assert.match(container.textContent ?? "", /Your recording was saved/);
  assert.match(container.textContent ?? "", /could not be reached/);
  assert.match(container.textContent ?? "", /No review rating/);
  controller.abort();
  f.cleanup();
});
