import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { dictionary } from "cmu-pronouncing-dictionary";
import type { PluginFrontendContext, PluginQuestionMountContext, PluginQuestionRenderer } from "learnharness-plugin-api";
import { activate } from "../src/main.ts";
import { mountPronunciationLessonEditor } from "../src/pronunciation-lesson-editor.ts";
import type { PronunciationLessonPayload } from "../src/pronunciation-lesson-contract.ts";
import { generateLessonPairs } from "../src/pronunciation-pairs.ts";
import { installCapture, settle } from "./support/fake-capture.ts";

type LessonRenderer = PluginQuestionRenderer<PronunciationLessonPayload, { done: true }>;

const ASSESSMENT = {
  status: "ok",
  scores: { accuracy: 91 },
  words: [{ word: "light", score: 88 }],
};

function fixture(options: { pairsFail?: boolean; settings?: { configured: boolean; region: string } } = {}) {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const surfaces: { title?: string; background?: string }[] = [];
  const unregistered: string[] = [];
  let renderer: LessonRenderer | undefined;
  const calls: { operation: string; input?: unknown }[] = [];
  const cleanup = activate({
    call: async (operation: string, input?: unknown) => {
      calls.push({ operation, input });
      if (operation === "get-settings") return options.settings ?? { configured: true, region: "westus" };
      if (operation === "get-lesson-pairs") {
        if (options.pairsFail) throw new Error("backend down");
        const { language, contrast } = input as PronunciationLessonPayload;
        return generateLessonPairs(language, contrast);
      }
      if (operation === "get-reference-audio") {
        return { status: "ok", audioBase64: Buffer.from("audio").toString("base64"), contentType: "audio/mpeg", voice: "en-US", cached: false };
      }
      if (operation === "assess-pronunciation") return ASSESSMENT;
      return {};
    },
    ui: {
      mountMarkdown(element: HTMLElement, content: { text: string }) {
        element.textContent = content.text;
        return { update() {}, dispose() {} };
      },
      openSurface(props: { title?: string; background?: string; content: (container: HTMLElement, signal: AbortSignal) => void }) {
        surfaces.push({ title: props.title, background: props.background });
        const container = document.createElement("div");
        props.content(container, new AbortController().signal);
        document.body.append(container);
        return { update() {}, dispose() {} };
      },
    },
    onNotification() { return () => {}; },
    registerQuestionRenderer(value: LessonRenderer) {
      if (value.id === "pronunciation-lesson") renderer = value;
      return () => { unregistered.push(value.id); };
    },
    registerSettings() { return () => {}; },
    registerProblemRenderer() { return () => {}; },
    registerAction() { return () => {}; },
    placeAction() { return () => {}; },
    registerView() { return () => {}; },
  } as unknown as PluginFrontendContext);
  return { document, renderer: renderer!, cleanup, surfaces, calls, unregistered };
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

async function mountCard(payload: PronunciationLessonPayload, options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options);
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  f.renderer.mountQuestion!(container, mountContext(controller.signal, payload));
  await settle();
  return { ...f, container, controller };
}

function rowWords(container: HTMLElement): string[][] {
  return Array.from(container.querySelectorAll(".lh-coach-lesson__pair")).map(row =>
    Array.from(row.querySelectorAll(".lh-coach-lesson__word")).map(word => word.textContent ?? ""));
}

function buttonLabelled(container: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find(item => item.textContent === label);
  assert.ok(found, `the ${label} button is rendered`);
  return found as HTMLButtonElement;
}

const referenceCalls = (calls: { operation: string; input?: unknown }[]) => calls.filter(call => call.operation === "get-reference-audio");

test("the card asks the backend for the pairs and shows them with the contrast, once-per-card settings and enabled play buttons", async () => {
  const f = await mountCard({ language: "en-US", contrast: "l-r" });
  const expected = generateLessonPairs("en-US", "l-r");
  assert.deepEqual(f.calls.filter(call => call.operation === "get-lesson-pairs").map(call => call.input), [{ language: "en-US", contrast: "l-r" }]);
  assert.deepEqual(rowWords(f.container), expected.pairs.map(pair => [pair.a.text, pair.b.text]));
  assert.equal(f.container.querySelectorAll(".lh-coach-lesson__play").length, expected.pairs.length * 2);
  assert.equal(f.container.querySelectorAll(".lh-coach-lesson__drill").length, expected.pairs.length * 2);
  assert.match(f.container.textContent ?? "", /\/l\/ versus \/ɹ\//);
  assert.match(f.container.textContent ?? "", /Contrast \/l\/ and \/ɹ\//);
  assert.equal(f.container.querySelector(".lh-coach-lesson__notice"), null);
  assert.equal(f.calls.filter(call => call.operation === "get-settings").length, 1);
  for (const play of f.container.querySelectorAll<HTMLButtonElement>(".lh-coach-lesson__play")) assert.equal(play.disabled, false);
  f.controller.abort();
  f.cleanup();
});

test("without an Azure key every Play button is disabled with the settings reason", async () => {
  const f = await mountCard({ language: "en-US", contrast: "l-r" }, { settings: { configured: false, region: "" } });
  const sides = f.container.querySelectorAll(".lh-coach-lesson__side");
  assert.ok(sides.length >= 8);
  for (const side of sides) {
    assert.equal(side.querySelector<HTMLButtonElement>(".lh-coach-lesson__play")!.disabled, true);
    assert.match(side.querySelector(".lh-coach-lesson__play-status")?.textContent ?? "", /Add an Azure Speech key/);
  }
  f.controller.abort();
  f.cleanup();
});

test("each Play button plays its own word of the pair", async () => {
  const f = await mountCard({ language: "en-US", contrast: "l-r" });
  const [first] = generateLessonPairs("en-US", "l-r").pairs;
  const plays = f.container.querySelectorAll<HTMLButtonElement>(".lh-coach-lesson__play");
  plays[0]!.click();
  await settle();
  plays[1]!.click();
  await settle();
  assert.deepEqual(referenceCalls(f.calls).map(call => call.input), [
    { text: first!.a.text, locale: "en-US" },
    { text: first!.b.text, locale: "en-US" },
  ]);
  f.controller.abort();
  f.cleanup();
});

test("Drill this opens a dimmed surface for that exact word, plays it, and scores a recording of it", async () => {
  const capture = installCapture();
  try {
    const f = await mountCard({ language: "en-US", contrast: "l-r" });
    const [first] = generateLessonPairs("en-US", "l-r").pairs;
    const drills = f.container.querySelectorAll<HTMLButtonElement>(".lh-coach-lesson__drill");
    drills[1]!.click();
    assert.deepEqual(f.surfaces, [{ title: "Read-aloud drill", background: "dimmed" }]);
    const surface = f.document.querySelector(".lh-coach-lesson-drill") as HTMLElement;
    assert.equal(surface.querySelector(".lh-coach-lesson-drill__text")?.textContent, first!.b.text);
    await settle();
    buttonLabelled(surface, "Play reference").click();
    await settle();
    assert.deepEqual(referenceCalls(f.calls).at(-1)?.input, { text: first!.b.text, locale: "en-US" });
    assert.equal(buttonLabelled(surface, "Stop").disabled, true);
    buttonLabelled(surface, "Record").click();
    await settle();
    assert.equal(buttonLabelled(surface, "Stop").disabled, false);
    assert.equal(buttonLabelled(surface, "Record").disabled, true);
    capture.speak(800);
    buttonLabelled(surface, "Stop").click();
    await settle();
    const assess = f.calls.find(call => call.operation === "assess-pronunciation");
    assert.ok(assess, "the clip is sent for assessment");
    const sent = assess.input as { wavBase64: string; referenceText: string; locale: string; recordWeakSounds?: boolean };
    assert.equal(sent.referenceText, first!.b.text);
    assert.equal(sent.locale, "en-US");
    assert.equal(sent.recordWeakSounds, true, "the card drill feeds weak-sound review");
    assert.equal((Buffer.from(sent.wavBase64, "base64").length - 44) / 2, 800);
    assert.match(surface.textContent ?? "", /Assessment received\. Accuracy 91\./);
    assert.match(surface.textContent ?? "", /light — 88/);
    f.controller.abort();
    f.cleanup();
  } finally {
    capture.restore();
  }
});

test("a zh-CN card drills the character with the zh-CN locale", async () => {
  const capture = installCapture();
  const f = await mountCard({ language: "zh-CN", contrast: "tone-2-3" });
  const [first] = generateLessonPairs("zh-CN", "tone-2-3").pairs;
  f.container.querySelector<HTMLButtonElement>(".lh-coach-lesson__drill")!.click();
  const surface = f.document.querySelector(".lh-coach-lesson-drill") as HTMLElement;
  assert.equal(surface.querySelector(".lh-coach-lesson-drill__text")?.textContent, first!.a.text);
  assert.equal(surface.querySelector(".lh-coach-lesson-drill__text")?.getAttribute("lang"), "zh-CN");
  await settle();
  buttonLabelled(surface, "Play reference").click();
  await settle();
  assert.deepEqual(referenceCalls(f.calls).at(-1)?.input, { text: first!.a.text, locale: "zh-CN" });
  assert.equal(f.container.querySelector(".lh-coach-lesson__hint")?.textContent, first!.a.hint);
  buttonLabelled(surface, "Record").click();
  await settle();
  capture.speak(400);
  buttonLabelled(surface, "Stop").click();
  await settle();
  const sent = f.calls.find(call => call.operation === "assess-pronunciation")?.input as { referenceText: string; locale: string };
  assert.deepEqual([sent.referenceText, sent.locale], [first!.a.text, "zh-CN"]);
  capture.restore();
  f.controller.abort();
  f.cleanup();
});

test("tone-4-neutral has one pair, so the card says so and does not pad it", async () => {
  const f = await mountCard({ language: "zh-CN", contrast: "tone-4-neutral" });
  assert.equal(f.container.querySelector(".lh-coach-lesson__notice")?.textContent, "Only 1 dictionary pair matched this target; showing them without inventing more.");
  assert.deepEqual(rowWords(f.container), [["骂", "吗"]]);
  f.controller.abort();
  f.cleanup();
});

test("a card with enough pairs shows no shortfall notice", async () => {
  const f = await mountCard({ language: "zh-CN", contrast: "tone-3-4" });
  assert.equal(f.container.querySelector(".lh-coach-lesson__notice"), null);
  assert.equal(rowWords(f.container).length, 8);
  f.controller.abort();
  f.cleanup();
});

test("final-t-d cards show pairs that differ only at the end of the word", async () => {
  const f = await mountCard({ language: "en-US", contrast: "final-t-d" });
  const rows = rowWords(f.container);
  assert.ok(rows.length >= 4);
  for (const [a, b] of rows) {
    const left = dictionary[a!]!.split(" ");
    const right = dictionary[b!]!.split(" ");
    assert.equal(left.length, right.length);
    assert.deepEqual(left.slice(0, -1), right.slice(0, -1));
    assert.deepEqual([left.at(-1), right.at(-1)], ["T", "D"]);
  }
  f.controller.abort();
  f.cleanup();
});

test("a backend failure leaves the contrast and a notice instead of an empty card", async () => {
  const f = await mountCard({ language: "en-US", contrast: "l-r" }, { pairsFail: true });
  assert.match(f.container.textContent ?? "", /\/l\/ versus \/ɹ\//);
  assert.equal(f.container.querySelector(".lh-coach-lesson__notice")?.textContent, "The practice pairs could not be loaded.");
  assert.equal(f.container.querySelectorAll(".lh-coach-lesson__pair").length, 0);
  f.controller.abort();
  f.cleanup();
});

test("aborting before the pairs arrive mounts nothing", async () => {
  const f = fixture();
  const container = f.document.createElement("div");
  const controller = new AbortController();
  f.renderer.mountQuestion!(container, mountContext(controller.signal, { language: "en-US", contrast: "l-r" }));
  controller.abort();
  await settle();
  assert.equal(container.querySelector(".lh-coach-lesson"), null);
  f.cleanup();
});

test("the answered transcript card shows the contrast and pairs, not the raw answer", async () => {
  const f = fixture();
  const container = f.document.createElement("div");
  f.document.body.append(container);
  const controller = new AbortController();
  const answered = f.renderer.mountAnswered!;
  assert.ok(answered, "the lesson renderer has a mountAnswered slot");
  const dispose = answered(container, { ...mountContext(controller.signal, { language: "en-US", contrast: "th-s" }), answer: { done: true } });
  await settle();
  const expected = generateLessonPairs("en-US", "th-s");
  assert.deepEqual(rowWords(container), expected.pairs.map(pair => [pair.a.text, pair.b.text]));
  assert.match(container.textContent ?? "", /\/θ\/ versus \/s\//);
  assert.doesNotMatch(container.textContent ?? "", /done|Contrast \/l\//);
  assert.equal(container.querySelector(".lh-coach-lesson__prompt"), null);
  (dispose as () => void)();
  assert.equal(container.querySelector(".lh-coach-lesson"), null);
  controller.abort();
  f.cleanup();
});

test("the registered renderer mounts the Done reviewing editor and is unregistered with the plugin", () => {
  const f = fixture();
  const container = f.document.createElement("div");
  const published: unknown[] = [];
  const controller = new AbortController();
  void f.renderer.mountAnswerEditor(container as unknown as HTMLElement, {
    answer: { status: "empty" },
    active: true,
    onChange: (state: unknown) => { published.push(state); },
    signal: controller.signal,
  } as never);
  buttonLabelled(container as unknown as HTMLElement, "Done reviewing").click();
  assert.deepEqual(published, [{ status: "ready", value: { done: true } }]);
  controller.abort();
  f.cleanup();
  assert.ok(f.unregistered.includes("pronunciation-lesson"));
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
