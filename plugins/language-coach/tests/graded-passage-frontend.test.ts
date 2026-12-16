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
  PluginQuestionAnswerState,
  PluginQuestionEditorProps,
  PluginQuestionGradingContext,
  PluginQuestionMountContext,
  PluginQuestionRenderer,
  PluginQuestionTypeDefinition,
} from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { activate as activateFrontend } from "../src/main.ts";
import type { PassageAnswer, PassagePayload, PassageQuestion, PassageResult } from "../src/passage-contract.ts";
import { PASSAGE_EN_VOCAB, PASSAGE_ZH_GLOSSES, PASSAGE_ZH_VOCAB } from "./fixtures/passage-vocab.ts";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });

/** Polls until the condition holds, so a busy host only slows the test down; fails after a bounded wait. */
async function waitFor(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const QUESTIONS: PassageQuestion[] = [
  { question: "Where does the ferry go?", options: ["North", "South", "East", "West"], correctIndex: 0 },
  { question: "What waits in the harbor?", options: ["The boat", "The ferry", "The cargo", "The deck"], correctIndex: 1 },
  { question: "Who boards the ferry?", options: ["Nobody", "The crew", "Ana", "The deck"], correctIndex: 2 },
];

const PASSAGE_TEXT = Array(114).fill("water").concat(["ferry", "ferry", "harbor", "harbor", "cargo", "cargo"]).join(" ");

type PassageRenderer = PluginQuestionRenderer<PassagePayload, PassageAnswer>;

type FrontendFixture = {
  document: Document;
  renderer: PassageRenderer;
  passage: PluginQuestionTypeDefinition;
  /** The frontend `call` bridge: routed to the activated backend handlers, with no stubbed sender. */
  call: (name: string, input?: unknown) => Promise<unknown>;
  cleanup: () => void;
};

/** The real backend and the real frontend entry activated side by side over the committed fixture vocabulary. */
function fixture(): FrontendFixture {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "passage-frontend-"));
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
      return () => { if (value.id === "graded-passage") passage = undefined; };
    },
    registerProblemType() {
      return () => {};
    },
    registerInstructions() {
      return () => {};
    },
    registerTools() {
      return () => {};
    },
  } as unknown as PluginBackendContext);

  let renderer: PassageRenderer | undefined;
  const frontendCleanup = activateFrontend({
    call: async (name: string, input?: unknown) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Missing handler ${name}`);
      return handler(input);
    },
    ui: {
      mountMarkdown(element: HTMLElement, content: { text: string }) {
        element.textContent = content.text;
        return { update() {}, dispose() {} };
      },
    },
    onNotification() {
      return () => {};
    },
    registerQuestionRenderer(value: PassageRenderer) {
      if (value.id === "graded-passage") renderer = value;
      return () => { if (value.id === "graded-passage") renderer = undefined; };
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

  return {
    document,
    get renderer() {
      if (!renderer) throw new Error("The graded-passage renderer is not registered.");
      return renderer;
    },
    get passage() {
      if (!passage) throw new Error("The graded-passage question type is not registered.");
      return passage;
    },
    call: async (name: string, input?: unknown) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Missing handler ${name}`);
      return handler(input);
    },
    cleanup() {
      frontendCleanup();
      backendCleanup();
    },
  };
}

function mountContext(signal: AbortSignal, input: PassagePayload): PluginQuestionMountContext<PassagePayload> {
  return {
    input: { question: "Read the passage.", type: "check", nodeId: "node-1", payload: input },
    chatId: "chat-1",
    questionId: "question-1",
    contractVersion: 1,
    variant: "teach",
    signal,
  };
}

function editorProps(signal: AbortSignal, input: PassagePayload, onChange: PluginQuestionEditorProps["onChange"]): PluginQuestionEditorProps<PassagePayload> {
  return { ...mountContext(signal, input), active: true, answer: { status: "empty" }, onChange };
}

function payload(): PassagePayload {
  return { language: "en-US", text: PASSAGE_TEXT, plannedWords: ["ferry", "harbor", "cargo"], names: [], questions: QUESTIONS, mode: "read-first" };
}

/** The radios of one question, in option order. */
function questionRadios(container: HTMLElement, questionIndex: number): HTMLInputElement[] {
  const item = container.querySelectorAll(".lh-coach-passage-questions__item")[questionIndex];
  return item ? [...item.querySelectorAll<HTMLInputElement>('input[type="radio"]')] : [];
}

function choose(container: HTMLElement, document: Document, questionIndex: number, optionIndex: number): void {
  const radio = questionRadios(container, questionIndex)[optionIndex];
  assert.ok(radio, `missing option ${optionIndex} of question ${questionIndex}`);
  radio.checked = true;
  radio.dispatchEvent(new document.defaultView!.Event("change"));
}

test("the passage card renders the text and questions, publishes ready only when complete, and the answered view shows score and words", async () => {
  const f = fixture();
  const controller = new AbortController();
  const input = payload();
  try {
    await f.call("save-learner-profile", { locale: "en-US", workingLevel: 2 });

    const questionContainer = f.document.createElement("div");
    f.document.body.append(questionContainer);
    f.renderer.mountQuestion!(questionContainer, mountContext(controller.signal, input));
    assert.equal(questionContainer.querySelector(".lh-coach-passage__text")?.textContent, PASSAGE_TEXT);
    assert.equal(questionContainer.querySelectorAll(".lh-coach-passage-questions__item").length, 0, "the text view has no questions");

    const editorContainer = f.document.createElement("div");
    f.document.body.append(editorContainer);
    const published: { value?: PluginQuestionAnswerState } = {};
    f.renderer.mountAnswerEditor!(editorContainer, editorProps(controller.signal, input, value => { published.value = value; }));
    assert.equal(editorContainer.querySelectorAll(".lh-coach-passage-questions__item").length, 3);
    assert.equal(editorContainer.querySelectorAll('input[type="radio"]').length, 12);
    assert.equal(editorContainer.textContent?.includes("Where does the ferry go?"), true);

    choose(editorContainer, f.document, 0, 0);
    choose(editorContainer, f.document, 1, 1);
    assert.deepEqual(published.value, { status: "unready", value: { choices: [0, 1, null] } }, "a partial answer is published unready, never ready");

    choose(editorContainer, f.document, 2, 2);
    assert.deepEqual(published.value, { status: "ready", value: { choices: [0, 1, 2] } });
    // The deepEqual pins the published shape; the editor publishes the answer shape defined by the contract.
    const state = published.value as PluginQuestionAnswerState;
    assert.ok(state.status === "ready");
    const answer = state.value as PassageAnswer;
    assert.equal(f.passage.validateAnswer!({ ...mountContext(controller.signal, input), questionId: "question-1", answer }), undefined);
    const graded = f.passage.gradeAnswer!({
      ...mountContext(controller.signal, input),
      questionId: "question-1",
      answer,
      signal: controller.signal,
    } as PluginQuestionGradingContext<PassagePayload, PassageAnswer>) as PassageResult;

    const answeredContainer = f.document.createElement("div");
    f.document.body.append(answeredContainer);
    f.renderer.mountAnswered!(answeredContainer, {
      ...mountContext(controller.signal, input),
      answer,
      grading: { result: graded as unknown as JsonValue },
    });
    assert.match(answeredContainer.textContent ?? "", /Score: 3 of 3/);
    assert.match(answeredContainer.textContent ?? "", /New words: ferry, harbor, cargo/);
  } finally {
    controller.abort();
    f.cleanup();
  }
});

/** The checked option of each question, -1 where none is checked. */
function checkedOptions(container: HTMLElement): number[] {
  return [0, 1, 2].map(questionIndex => questionRadios(container, questionIndex).findIndex(radio => radio.checked));
}

test("the answer editor restores a saved answer, follows update(), and publishes fresh copies", async () => {
  const f = fixture();
  const controller = new AbortController();
  const input = payload();
  try {
    const container = f.document.createElement("div");
    f.document.body.append(container);
    const published: PluginQuestionAnswerState[] = [];
    const saved: PluginQuestionAnswerState = { status: "ready", value: { choices: [1, 2, 3] } };
    const editor = await f.renderer.mountAnswerEditor(container, { ...editorProps(controller.signal, input, value => { published.push(value); }), answer: saved });
    // A remount with the saved draft shows it, so the learner never submits choices they cannot see.
    assert.deepEqual(checkedOptions(container), [1, 2, 3]);

    choose(container, f.document, 0, 3);
    assert.deepEqual(published, [{ status: "ready", value: { choices: [3, 2, 3] } }]);
    choose(container, f.document, 1, 0);
    assert.deepEqual(published[1], { status: "ready", value: { choices: [3, 0, 3] } });
    assert.deepEqual(published[0], { status: "ready", value: { choices: [3, 2, 3] } }, "a later change never rewrites an earlier publication");

    editor.update({ answer: { status: "ready", value: { choices: [0, 0, 0] } }, active: false });
    assert.deepEqual(checkedOptions(container), [0, 0, 0]);
    assert.ok([...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')].every(radio => radio.disabled), "an inactive editor is disabled");
    editor.update({ answer: { status: "empty" }, active: true });
    assert.deepEqual(checkedOptions(container), [-1, -1, -1]);
    assert.ok([...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')].every(radio => !radio.disabled));
  } finally {
    controller.abort();
    f.cleanup();
  }
});

test("a half-answered passage survives the host's update() re-renders and remounts, and the last choice publishes ready", async () => {
  const f = fixture();
  const controller = new AbortController();
  const input = payload();
  try {
    const container = f.document.createElement("div");
    f.document.body.append(container);
    const published: PluginQuestionAnswerState[] = [];
    // The host's draft is the latest publication; it calls update() with it on every render (collapse, expand).
    const draft = (): PluginQuestionAnswerState => published.at(-1) ?? { status: "empty" };
    const editor = await f.renderer.mountAnswerEditor(container, editorProps(controller.signal, input, value => { published.push(value); }));
    choose(container, f.document, 0, 2);
    choose(container, f.document, 1, 1);
    editor.update({ answer: draft(), active: false });
    editor.update({ answer: draft(), active: true });
    assert.deepEqual(checkedOptions(container), [2, 1, -1]);
    assert.deepEqual(draft(), { status: "unready", value: { choices: [2, 1, null] } });
    choose(container, f.document, 2, 3);
    assert.deepEqual(draft(), { status: "ready", value: { choices: [2, 1, 3] } });

    const remounted = f.document.createElement("div");
    f.document.body.append(remounted);
    const partial: PluginQuestionAnswerState = { status: "unready", value: { choices: [2, 1, null] } };
    await f.renderer.mountAnswerEditor(remounted, { ...editorProps(controller.signal, input, () => {}), answer: partial });
    assert.deepEqual(checkedOptions(remounted), [2, 1, -1], "a remount restores an unready draft");
  } finally {
    controller.abort();
    f.cleanup();
  }
});

test("two passage cards in one document get their own radio groups, so one never clears the other's choices", async () => {
  const f = fixture();
  const controller = new AbortController();
  const input = payload();
  try {
    const names = (container: HTMLElement) => [0, 1, 2].map(questionIndex => new Set(questionRadios(container, questionIndex).map(radio => radio.name)));
    const first = f.document.createElement("div");
    const second = f.document.createElement("div");
    f.document.body.append(first, second);
    await f.renderer.mountAnswerEditor(first, editorProps(controller.signal, input, () => {}));
    await f.renderer.mountAnswerEditor(second, editorProps(controller.signal, input, () => {}));
    const firstNames = names(first);
    const secondNames = names(second);
    // Within a card each question's 4 radios share one group; across the page every group name is distinct.
    for (const group of [...firstNames, ...secondNames]) assert.equal(group.size, 1);
    const all = [...firstNames, ...secondNames].map(group => [...group][0]);
    assert.equal(new Set(all).size, 6, `radio group names collide: ${all.join(", ")}`);
  } finally {
    controller.abort();
    f.cleanup();
  }
});

test("planned words are highlighted only once the questions are answered, and a tap changes nothing graded", async () => {
  const f = fixture();
  const controller = new AbortController();
  const input = payload();
  try {
    await f.call("save-learner-profile", { locale: "en-US", workingLevel: 2 });

    const questionContainer = f.document.createElement("div");
    f.document.body.append(questionContainer);
    f.renderer.mountQuestion!(questionContainer, mountContext(controller.signal, input));
    await waitFor(() => questionContainer.querySelectorAll("button.lh-coach-passage-reader__word").length > 0, "the reader tokens");
    assert.equal(questionContainer.querySelectorAll("[data-planned]").length, 0, "no highlight while the questions are unanswered");

    const editorContainer = f.document.createElement("div");
    f.document.body.append(editorContainer);
    const published: { value?: PluginQuestionAnswerState } = {};
    f.renderer.mountAnswerEditor!(editorContainer, editorProps(controller.signal, input, value => { published.value = value; }));
    choose(editorContainer, f.document, 0, 1);
    choose(editorContainer, f.document, 1, 0);
    choose(editorContainer, f.document, 2, 2);
    assert.deepEqual(published.value, { status: "ready", value: { choices: [1, 0, 2] } });
    assert.ok(published.value && published.value.status === "ready");
    const answer = published.value.value as PassageAnswer;
    const validateContext = () => ({ ...mountContext(controller.signal, input), questionId: "question-1", answer });
    const gradeContext = () => ({ ...validateContext(), signal: controller.signal } as PluginQuestionGradingContext<PassagePayload, PassageAnswer>);
    assert.equal(f.passage.validateAnswer!(validateContext()), undefined);
    const graded = f.passage.gradeAnswer!(gradeContext()) as PassageResult;

    // A tap during the questions opens the dictionary card but is interaction only: it never touches the graded answer.
    const ferryButton = [...questionContainer.querySelectorAll("button.lh-coach-passage-reader__word")]
      .find(button => button.querySelector(".lh-coach-passage-reader__characters")?.textContent === "ferry");
    assert.ok(ferryButton, "the planned word is tappable");
    ferryButton.dispatchEvent(new f.document.defaultView!.Event("click"));
    await waitFor(() => Boolean(questionContainer.querySelector(".lh-coach-word-card")), "the tapped word card");
    assert.equal(f.passage.validateAnswer!(validateContext()), undefined, "the tap does not change validation");
    assert.deepEqual(f.passage.gradeAnswer!(gradeContext()), graded, "the tap does not change the graded result");
    assert.equal(questionContainer.querySelectorAll("[data-planned]").length, 0, "the question view never gains the highlight");

    const answeredContainer = f.document.createElement("div");
    f.document.body.append(answeredContainer);
    f.renderer.mountAnswered!(answeredContainer, {
      ...mountContext(controller.signal, input),
      answer,
      grading: { result: graded as unknown as JsonValue },
    });
    await waitFor(() => answeredContainer.querySelectorAll("[data-planned]").length === 6, "the planned words highlighted after the answers");
  } finally {
    controller.abort();
    f.cleanup();
  }
});
