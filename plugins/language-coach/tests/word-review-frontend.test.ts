import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import type { PluginFrontendContext, PluginProblemEditorProps, PluginProblemProcessingOutcome, PluginProblemRenderer } from "learnharness-plugin-api";
import { activate } from "../src/main.ts";
import type { WordReviewPayload, WordReviewSubmission } from "../src/word-review-contract.ts";
import { START } from "./support/spoken-review-fixture.ts";
import { wordReviewFixture, type WordReviewBackend } from "./support/word-review-fixture.ts";

type Renderer = PluginProblemRenderer<WordReviewPayload, WordReviewSubmission>;

const READ_MEANING: WordReviewPayload = { language: "en-US", headword: "think", direction: "read-meaning" };
const HEAR_MEANING: WordReviewPayload = { language: "en-US", headword: "think", direction: "hear-meaning" };
const SAY_WORD: WordReviewPayload = { language: "en-US", headword: "think", direction: "say-word" };

function fixture() {
  const backend = wordReviewFixture({ now: () => START });
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  let renderer: Renderer | undefined;
  const frontendCleanup = activate({
    ui: { mountMarkdown(element: HTMLElement, content: { text: string }) { element.textContent = content.text; return { update() {}, dispose() {} }; } },
    call: (operation: string, input?: unknown) => backend.call(operation, input),
    onNotification() {
      return () => {};
    },
    registerQuestionRenderer() {
      return () => {};
    },
    registerProblemRenderer(value: Renderer) {
      if (value.id === "word-review") renderer = value;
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
  return {
    document,
    backend: backend as WordReviewBackend,
    renderer: renderer!,
    cleanup() {
      frontendCleanup();
      backend.cleanup();
    },
  };
}

function editorProps(document: Document, payload: WordReviewPayload, submission: PluginProblemEditorProps<WordReviewPayload>["submission"], active: boolean) {
  const changes: unknown[] = [];
  const controller = new AbortController();
  const props: PluginProblemEditorProps<WordReviewPayload> = {
    input: { statement: "Choose the meaning.", mode: "recall", modelSolution: "The meaning.", payload },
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

test("read-meaning shows the word and four options", async () => {
  const f = fixture();
  const editor = editorProps(f.document, READ_MEANING, { status: "empty" }, true);
  f.document.body.append(editor.container);
  const handle = await f.renderer.mountSubmissionEditor(editor.container, editor.props);
  assert.ok(handle);
  assert.match(editor.container.textContent ?? "", /think/);
  const options = [...editor.container.querySelectorAll(".lh-coach-word-review__option")];
  assert.equal(options.length, 4);
  assert.ok(options.some(option => option.textContent === "思考"), "the correct gloss is one of the options");
  handle.dispose();
  editor.controller.abort();
  f.cleanup();
});

test("hear-meaning shows a Play button and no word text", async () => {
  const f = fixture();
  const editor = editorProps(f.document, HEAR_MEANING, { status: "empty" }, true);
  f.document.body.append(editor.container);
  const handle = await f.renderer.mountSubmissionEditor(editor.container, editor.props);
  const play = editor.container.querySelector(".lh-coach-word-review__play");
  assert.ok(play, "a Play button is shown");
  assert.equal(play.textContent, "Play");
  assert.doesNotMatch(editor.container.textContent ?? "", /think/, "the word text is not shown");
  assert.equal(editor.container.querySelectorAll(".lh-coach-word-review__option").length, 4);
  handle.dispose();
  editor.controller.abort();
  f.cleanup();
});

test("say-word shows the meaning and a recording control", async () => {
  const f = fixture();
  const editor = editorProps(f.document, SAY_WORD, { status: "empty" }, true);
  f.document.body.append(editor.container);
  const handle = await f.renderer.mountSubmissionEditor(editor.container, editor.props);
  assert.match(editor.container.textContent ?? "", /思考/, "the word's meaning is shown");
  assert.ok(editor.container.querySelector("button"), "a recording control is shown");
  handle.dispose();
  editor.controller.abort();
  f.cleanup();
});

test("choosing an option publishes a ready { choice } submission", async () => {
  const f = fixture();
  const editor = editorProps(f.document, READ_MEANING, { status: "empty" }, true);
  f.document.body.append(editor.container);
  const handle = await f.renderer.mountSubmissionEditor(editor.container, editor.props);
  const options = [...editor.container.querySelectorAll(".lh-coach-word-review__option")];
  (options[2] as HTMLButtonElement).click();
  assert.deepEqual(editor.changes.at(-1), { status: "ready", value: { choice: 2 } });
  handle.dispose();
  editor.controller.abort();
  f.cleanup();
});

test("the submitted view shows the result and the next due date", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  const context = {
    input: { statement: "Choose the meaning.", mode: "recall" as const, modelSolution: "The meaning.", payload: READ_MEANING },
    chatId: "chat-1",
    problemId: "problem-1",
    contractVersion: 1,
    signal: controller.signal,
    submission: { choice: 3 },
    processing: { result: { correct: true, review: { word: "think", rating: "Good", due: Date.UTC(2026, 0, 3) } } },
  };
  f.renderer.mountSubmitted!(container, context);
  assert.match(container.textContent ?? "", /Correct/);
  assert.match(container.textContent ?? "", /2026-01-03/, "the next due date is shown");
  controller.abort();
  f.cleanup();
});

test("the submitted view reports unavailable results without a false verdict", () => {
  for (const payload of [READ_MEANING, SAY_WORD]) {
    const outcomes: (PluginProblemProcessingOutcome | undefined)[] = [undefined, { result: {} }, { result: { review: { word: "think", rating: null, due: null } } }];
    for (const processing of outcomes) {
      const f = fixture();
      const { props, container, controller } = editorProps(f.document, payload, { status: "empty" }, false);
      f.renderer.mountSubmitted!(container, { ...props, submission: { choice: 0 }, processing });
      assert.match(container.textContent ?? "", /result.*unavailable/i);
      assert.doesNotMatch(container.textContent ?? "", /Not correct/);
      controller.abort();
      f.cleanup();
    }
  }
});
