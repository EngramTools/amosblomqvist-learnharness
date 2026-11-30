import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import type { PluginFrontendContext, PluginQuestionMountContext, PluginQuestionRenderer } from "learnharness-plugin-api";
import { activate } from "../src/main.ts";
import { mountPronunciationLessonEditor } from "../src/pronunciation-lesson-editor.ts";
import type { PronunciationLessonPayload } from "../src/pronunciation-lesson-contract.ts";

type LessonRenderer = PluginQuestionRenderer<PronunciationLessonPayload, { done: true }>;

function fixture() {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const surfaces: { title?: string }[] = [];
  let renderer: LessonRenderer | undefined;
  const calls: { operation: string; input?: unknown }[] = [];
  const cleanup = activate({
    call: async (operation: string, input?: unknown) => {
      calls.push({ operation, input });
      if (operation === "get-settings") return { configured: true, region: "westus" };
      if (operation === "get-reference-audio") {
        return { status: "ok", audioBase64: Buffer.from("audio").toString("base64"), contentType: "audio/mpeg", voice: "en-US", cached: false };
      }
      return {};
    },
    ui: {
      mountMarkdown(element: HTMLElement, content: { text: string }) {
        element.textContent = content.text;
        return { update() {}, dispose() {} };
      },
      openSurface(props: { title?: string; content: (container: HTMLElement, signal: AbortSignal) => void }) {
        surfaces.push({ title: props.title });
        const container = document.createElement("div");
        props.content(container, new AbortController().signal);
        document.body.append(container);
        return { update() {}, dispose() {} };
      },
    },
    onNotification() { return () => {}; },
    registerQuestionRenderer(value: LessonRenderer) {
      if (value.id === "pronunciation-lesson") renderer = value;
      return () => { renderer = undefined; };
    },
    registerSettings() { return () => {}; },
  } as unknown as PluginFrontendContext);
  return { document, renderer: renderer!, cleanup, surfaces, calls };
}

function mountContext(signal: AbortSignal, payload: PronunciationLessonPayload): PluginQuestionMountContext<PronunciationLessonPayload> {
  return {
    input: { question: "Contrast /l/ and /ɹ/.", type: "check", nodeId: "node-1", payload },
    chatId: "chat-1",
    questionId: "question-1",
    contractVersion: 1,
    variant: "teach",
    signal,
  };
}

test("the lesson card shows generated pairs with play and drill actions", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  f.renderer.mountQuestion!(container, mountContext(controller.signal, { language: "en-US", contrast: "l-r" }));
  const pairs = container.querySelectorAll(".lh-coach-lesson__pair");
  assert.ok(pairs.length >= 4);
  const plays = container.querySelectorAll(".lh-coach-lesson__play");
  const drills = container.querySelectorAll(".lh-coach-lesson__drill");
  assert.equal(plays.length, pairs.length * 2);
  assert.equal(drills.length, pairs.length * 2);
  assert.match(container.textContent ?? "", /\/l\/ versus \/ɹ\//);
  controller.abort();
  f.cleanup();
});

test("drill this opens a read-aloud surface for that word", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  f.renderer.mountQuestion!(container, mountContext(controller.signal, { language: "en-US", contrast: "l-r" }));
  const drill = container.querySelector(".lh-coach-lesson__drill") as HTMLButtonElement;
  drill.click();
  assert.equal(f.surfaces.at(-1)?.title, "Read-aloud drill");
  assert.match(f.document.body.textContent ?? "", /Record/);
  controller.abort();
  f.cleanup();
});

test("fewer-than-four pairs show the notice without inventing more", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  const controller = new AbortController();
  f.renderer.mountQuestion!(container, mountContext(controller.signal, { language: "zh-CN", contrast: "tone-2-3" }));
  assert.match(container.textContent ?? "", /Practice pairs/);
  controller.abort();
  f.cleanup();
});
test("the editor Done reviewing action publishes ready only while active", () => {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  const published: unknown[] = [];
  const controller = new AbortController();
  const handle = mountPronunciationLessonEditor(container as unknown as HTMLElement, {
    answer: { status: "empty" },
    active: true,
    onChange: (state: unknown) => { published.push(state); },
    signal: controller.signal,
  } as never);
  const button = container.querySelector("button") as HTMLButtonElement;
  button.click();
  assert.deepEqual(published, [{ status: "ready", value: { done: true } }]);
  handle.update({ active: false, answer: { status: "ready", value: { done: true } } } as never);
  button.click();
  assert.equal(published.length, 1);
  controller.abort();
});
