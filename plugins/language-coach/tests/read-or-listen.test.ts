import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { parseHTML } from "linkedom";
import type {
  PluginAgentDefinition,
  PluginAgentInputOptions,
  PluginBackendContext,
  PluginFrontendContext,
  PluginQuestionGradingContext,
  PluginQuestionTypeDefinition,
} from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { activate as activateFrontend } from "../src/main.ts";
import { isRecord } from "../src/json-record.ts";
import { LearnerStore } from "../src/learner-store.ts";
import { LEARNER_DATA_NOTICE } from "../src/learner-profile-tools.ts";
import { CHEAP_SLOT_MISSING, PASSAGE_NO_LEVEL } from "../src/passage-agent.ts";
import type { PassageAnswer, PassagePayload, PassageQuestion } from "../src/passage-contract.ts";
import { PASSAGE_EN_VOCAB, PASSAGE_ZH_GLOSSES, PASSAGE_ZH_VOCAB } from "./fixtures/passage-vocab.ts";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });

/** Polls until the condition holds; fails after a bounded wait. */
async function waitFor(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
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

/** A valid read-first passage: 114 known fillers and three planned words each used twice. */
function acceptedPassage(): PassagePayload {
  return { language: "en-US", text: PASSAGE_TEXT, plannedWords: ["ferry", "harbor", "cargo"], names: [], questions: QUESTIONS, mode: "read-first" };
}

/** A rejected passage: an unplanned list word ("harbor") and 92% coverage. */
function failingPassage(): PassagePayload {
  const text = Array(115).fill("water").concat(["harbor", "ferry", "ferry", "cargo", "cargo", "port", "port"], Array(9).fill("the")).join(" ");
  return { language: "en-US", text, plannedWords: ["ferry", "cargo", "port"], names: [], questions: QUESTIONS, mode: "read-first" };
}

function tempFolder(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporary.push(directory);
  return directory;
}

/** The committed fixture vocabulary written into the production loader's layout. */
function passageFixture() {
  const root = tempFolder("read-or-listen-");
  const directory = path.join(root, "plugin");
  const vocab = path.join(directory, "vocab");
  fs.mkdirSync(vocab, { recursive: true });
  fs.writeFileSync(path.join(vocab, "en-US.json"), JSON.stringify(PASSAGE_EN_VOCAB));
  fs.writeFileSync(path.join(vocab, "zh-CN.json"), JSON.stringify(PASSAGE_ZH_VOCAB));
  fs.writeFileSync(path.join(vocab, "zh-CN-glosses.json"), JSON.stringify(PASSAGE_ZH_GLOSSES));
  const dataDirectory = path.join(root, "data");
  fs.mkdirSync(dataDirectory, { recursive: true });
  return { directory, dataDirectory };
}

type Session = {
  id: string;
  definitionId: string;
  messages: Array<Record<string, unknown>>;
  pending: unknown[];
  status: string;
  error?: string;
  acceptedInputs: string[];
};

/** A fake agent service that records register/create/send and lets a test seed the transcript. */
function fakeAgents() {
  const registrations: PluginAgentDefinition[] = [];
  const creates: Array<{ definitionId: string; snapshot: Session }> = [];
  const sends: Array<{ id: string; text: string; options: PluginAgentInputOptions }> = [];
  const sessions = new Map<string, Session>();
  let created = 0;
  let seedOnCreate: PassagePayload | undefined;
  let errorOnCreate: string | undefined;

  const recordToolResult = (id: string, details: unknown, isError = false) => {
    const session = sessions.get(id);
    session?.messages.push({ role: "toolResult", toolCallId: `tool-${session.messages.length}`, toolName: "submit_passage", content: [], details, isError, timestamp: 0 });
  };

  const service = {
    register(definition: PluginAgentDefinition) {
      registrations.push(definition);
      return () => {};
    },
    create(definitionId: string): Session {
      const snapshot: Session = {
        id: `agent-${++created}`,
        definitionId,
        messages: [],
        pending: [],
        status: "idle",
        acceptedInputs: [],
      };
      sessions.set(snapshot.id, snapshot);
      creates.push({ definitionId, snapshot });
      if (errorOnCreate !== undefined) {
        snapshot.status = "error";
        snapshot.error = errorOnCreate;
      }
      if (seedOnCreate) recordToolResult(snapshot.id, seedOnCreate);
      return snapshot;
    },
    async send(id: string, text: string, options: PluginAgentInputOptions) {
      sends.push({ id, text, options });
      return sessions.get(id);
    },
    get(id: string) {
      return sessions.get(id);
    },
    list() {
      return [...sessions.values()];
    },
    async answer() { throw new Error("unused"); },
    async run() { throw new Error("unused"); },
    abort() {},
    subscribe() { return () => {}; },
    async dispose() {},
  };

  return { service, registrations, creates, sends, sessions, recordToolResult, setSeed: (payload?: PassagePayload) => { seedOnCreate = payload; }, setError: (message?: string) => { errorOnCreate = message; } };
}

function catalog(cheap: { model: { provider: string; id: string } } | null) {
  return {
    models: [],
    defaults: null,
    rolePins: { researcher: null, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null },
    slots: { strong: null, cheap, vision: null },
    providers: [],
  };
}

type BackendOptions = { cheap?: boolean };

/** A backend activated over the fixture vocabulary with fake agents, catalog and events. */
function passageAgentBackend(options: BackendOptions = {}) {
  const { directory, dataDirectory } = passageFixture();
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  const agents = fakeAgents();
  const emitted: Array<{ topic: string; data?: unknown }> = [];
  let catalogCalls = 0;
  let passage: PluginQuestionTypeDefinition | undefined;

  const ctx = {
    directory,
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit(topic: string, data?: unknown) { emitted.push({ topic, data }); } },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType(value: PluginQuestionTypeDefinition) {
      if (value.id === "graded-passage") passage = value;
      return () => {};
    },
    registerProblemType() { return () => {}; },
    registerInstructions() { return () => {}; },
    registerTools() { return () => {}; },
    agents: agents.service,
    inference: {
      catalog: async () => {
        catalogCalls += 1;
        return catalog(options.cheap === false ? null : { model: { provider: "test", id: "cheap-model" } });
      },
    },
    cleanup() {},
  } as unknown as PluginBackendContext;

  const cleanup = activateBackend(ctx, { now: () => 0 });
  const call = async (name: string, input?: unknown) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Missing handler ${name}`);
    return handler(input);
  };
  return {
    call,
    handlers,
    agents,
    emitted,
    catalogCalls,
    directory,
    dataDirectory,
    cleanup,
    get passage() {
      if (!passage) throw new Error("The graded-passage question type is not registered.");
      return passage;
    },
  };
}

/** The real frontend entry activated over the same handlers as a passage-agent backend. */
function frontendFixture() {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const backend = passageAgentBackend();
  const actions: Array<{ id: string; run: (context: unknown) => void | Promise<void> }> = [];
  const placements: unknown[] = [];
  const views: Array<{ id: string; name: string; mount: (container: HTMLElement, signal: AbortSignal) => void | (() => void) }> = [];
  const openedViews: string[] = [];
  let listener: ((event: { pluginId: string; topic: string; data?: unknown }) => void) | undefined;

  const ctx = {
    call: (name: string, input?: unknown) => backend.call(name, input),
    ui: {},
    onNotification(next: (event: { pluginId: string; topic: string; data?: unknown }) => void) {
      listener = next;
      return () => { listener = undefined; };
    },
    app: {
      openView(id: string) { openedViews.push(id); },
      pathname() { return ""; },
      openSession() {},
      openHome() {},
      openSettings() {},
    },
    registerView(view: (typeof views)[number]) {
      views.push(view);
      return () => {};
    },
    registerAction(action: (typeof actions)[number]) {
      actions.push(action);
      return () => {};
    },
    placeAction(placement: unknown) {
      placements.push(placement);
      return () => {};
    },
    registerQuestionRenderer() { return () => {}; },
    registerProblemRenderer() { return () => {}; },
    registerSettings() { return () => {}; },
  } as unknown as PluginFrontendContext;

  const frontendCleanup = activateFrontend(ctx, { playAudio: async () => {} });

  return {
    document,
    backend,
    actions,
    placements,
    views,
    openedViews,
    notify(topic: string, data?: unknown) {
      listener?.({ pluginId: "language-coach", topic, data });
    },
    cleanup() {
      frontendCleanup();
      backend.cleanup();
    },
  };
}

async function setEnLevel(backend: { call: (name: string, input?: unknown) => Promise<unknown> }, level: number, interests?: string[]): Promise<void> {
  await backend.call("save-learner-profile", { locale: "en-US", workingLevel: level, ...(interests ? { interests } : {}) });
}

/** The agent id from a start-passage reply, or a loud test failure. */
function replyAgentId(reply: unknown): string {
  if (!isRecord(reply) || typeof reply.id !== "string") throw new Error("Expected an agent id.");
  return reply.id;
}

/** The model-facing text of a tool result. */
function toolText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.filter(entry => isRecord(entry) && entry.type === "text").map(entry => String(entry.text)).join("\n");
}

test("start-passage registers one agent, creates one conversation and sends one prompt with the mode and interests", async () => {
  const backend = passageAgentBackend();
  try {
    await setEnLevel(backend, 2, ["travel", "cooking"]);

    const reply = await backend.call("start-passage", { requestId: "r1" });
    const firstId = replyAgentId(reply);

    assert.equal(backend.agents.registrations.length, 1);
    const definition = backend.agents.registrations[0]!;
    assert.deepEqual(definition.tools?.map(tool => tool.name).sort(), ["learner_profile", "submit_passage"]);

    assert.equal(backend.agents.creates.length, 1);
    assert.equal(backend.agents.sends.length, 1);
    const sent = backend.agents.sends[0]!;
    assert.equal(sent.options.purpose, "user");
    assert.ok(sent.text.includes("read-first"), `prompt mentions the scheduled mode: ${sent.text}`);
    assert.ok(sent.text.includes("travel") && sent.text.includes("cooking"), `prompt mentions the interests: ${sent.text}`);

    const again = await backend.call("start-passage", { requestId: "r1" });
    assert.equal(replyAgentId(again), firstId, "the same requestId returns the same agent");
    assert.equal(backend.agents.creates.length, 1, "no second conversation");
    assert.equal(backend.agents.sends.length, 1, "nothing sent twice");

    await backend.call("start-passage", { requestId: "r2" });
    assert.equal(backend.agents.registrations.length, 1, "the same registered agent");
    assert.equal(backend.agents.creates.length, 2);
    assert.equal(backend.agents.sends.length, 2, "a new prompt for the new request");
  } finally {
    backend.cleanup();
  }
});

test("start-passage without a working level rejects with the placement message and registers nothing", async () => {
  const backend = passageAgentBackend();
  try {
    await assert.rejects(() => backend.call("start-passage", { requestId: "r1" }), new RegExp(PASSAGE_NO_LEVEL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(backend.agents.registrations.length, 0);
    assert.equal(backend.catalogCalls, 0, "the catalog is never read without a level");
  } finally {
    backend.cleanup();
  }
});

test("start-passage without a cheap slot rejects with the configure message", async () => {
  const backend = passageAgentBackend({ cheap: false });
  try {
    await setEnLevel(backend, 2);
    await assert.rejects(() => backend.call("start-passage", { requestId: "r1" }), new RegExp(CHEAP_SLOT_MISSING.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(backend.agents.registrations.length, 0);
    assert.equal(backend.agents.creates.length, 0);
  } finally {
    backend.cleanup();
  }
});

test("with no saved interests the prompt asks for everyday life", async () => {
  const backend = passageAgentBackend();
  try {
    await setEnLevel(backend, 2);
    await backend.call("start-passage", { requestId: "r1" });
    assert.ok(backend.agents.sends[0]!.text.includes("everyday life"), backend.agents.sends[0]!.text);
  } finally {
    backend.cleanup();
  }
});

test("the agent's learner_profile tool result starts with the learner-data notice", async () => {
  const backend = passageAgentBackend();
  try {
    await setEnLevel(backend, 2, ["travel"]);
    await backend.call("start-passage", { requestId: "r1" });
    const definition = backend.agents.registrations[0]!;
    const profile = definition.tools!.find(tool => tool.name === "learner_profile")!;
    if (typeof profile.execute !== "function") throw new Error("learner_profile is not executable.");
    const result = await profile.execute("tool-call-1", {}, undefined);
    assert.ok(toolText(result.content).startsWith(LEARNER_DATA_NOTICE), toolText(result.content));
  } finally {
    backend.cleanup();
  }
});

test("submit_passage rejects a failing passage, accepts a valid one and stores it for get-passage-agent", async () => {
  const backend = passageAgentBackend();
  try {
    await setEnLevel(backend, 2, ["travel"]);
    const reply = await backend.call("start-passage", { requestId: "r1" });
    const agentId = replyAgentId(reply);
    const definition = backend.agents.registrations[0]!;
    const submit = definition.tools!.find(tool => tool.name === "submit_passage")!;
    if (typeof submit.execute !== "function") throw new Error("submit_passage is not executable.");
    assert.equal(submit.endRun, true, "submit_passage ends the run");

    const rejected = await submit.execute("tool-call-1", failingPassage(), undefined);
    assert.equal(rejected.isError, true, "a rejected passage is an error the model can rewrite");
    const offenders = toolText(rejected.content);
    assert.ok(offenders.includes('Unknown list word: "harbor" (not planned).'), offenders);
    assert.ok(offenders.includes("Coverage is 92%, needs 95%."), offenders);
    assert.equal(backend.emitted.filter(event => event.topic === "passage-ready").length, 0, "a rejection does not emit");

    const accepted = await submit.execute("tool-call-2", acceptedPassage(), undefined);
    assert.ok(!accepted.isError);
    assert.equal(backend.emitted.filter(event => event.topic === "passage-ready").length, 1);

    // The host stores the tool result in the transcript; get-passage-agent then reads it back.
    backend.agents.recordToolResult(agentId, acceptedPassage());
    const status = await backend.call("get-passage-agent", { id: agentId });
    if (!isRecord(status) || !isRecord(status.passage)) throw new Error("Expected the accepted passage.");
    assert.deepEqual(status.passage, acceptedPassage());
  } finally {
    backend.cleanup();
  }
});

test("submit_passage rejects a payload whose mode differs from the scheduled mode", async () => {
  const backend = passageAgentBackend();
  try {
    await setEnLevel(backend, 2);
    await backend.call("start-passage", { requestId: "r1" });
    const definition = backend.agents.registrations[0]!;
    const submit = definition.tools!.find(tool => tool.name === "submit_passage")!;
    if (typeof submit.execute !== "function") throw new Error("submit_passage is not executable.");
    const result = await submit.execute("tool-call-1", { ...acceptedPassage(), mode: "listen-first" }, undefined);
    assert.equal(result.isError, true);
    assert.ok(toolText(result.content).includes("The next passage must be read-first (scheduled by the plugin)."));
  } finally {
    backend.cleanup();
  }
});

test("activating registers the action, the practice top-bar placement and the view, and running opens the view", () => {
  const fixture = frontendFixture();
  try {
    assert.equal(fixture.actions.length, 1);
    assert.equal(fixture.actions[0]!.id, "read-or-listen");
    assert.deepEqual(fixture.placements[0], { id: "read-or-listen-top-bar", actionId: "read-or-listen", location: "top-bar", sessions: ["practice"] });
    assert.equal(fixture.views.length, 1);
    assert.equal(fixture.views[0]!.id, "read-or-listen");
    assert.equal(fixture.views[0]!.name, "Read or listen");

    fixture.actions[0]!.run({});
    assert.deepEqual(fixture.openedViews, ["read-or-listen"]);
  } finally {
    fixture.cleanup();
  }
});

test("the view shows \"Writing a passage…\", then the passage flow after passage-ready", async () => {
  const fixture = frontendFixture();
  try {
    await setEnLevel(fixture.backend, 2, ["travel"]);
    const container = fixture.document.createElement("div");
    fixture.document.body.append(container);
    fixture.views[0]!.mount(container, new AbortController().signal);

    await waitFor(() => container.textContent?.includes("Writing a passage…") ?? false, "the writing status");
    assert.ok(!container.querySelector(".lh-coach-read-or-listen__passage"), "no passage flow yet");

    const agentId = fixture.backend.agents.creates[0]!.snapshot.id;
    fixture.backend.agents.recordToolResult(agentId, acceptedPassage());
    fixture.notify("passage-ready");

    await waitFor(() => !!container.querySelector(".lh-coach-read-or-listen__passage"), "the passage flow");
    assert.ok(container.textContent?.includes("Read this passage"));
  } finally {
    fixture.cleanup();
  }
});

test("if the notification is missed, the on-mount read still finds the passage", async () => {
  const fixture = frontendFixture();
  try {
    await setEnLevel(fixture.backend, 2, ["travel"]);
    // The agent already accepted its passage before the view mounted; no notification is fired.
    fixture.backend.agents.setSeed(acceptedPassage());
    const container = fixture.document.createElement("div");
    fixture.document.body.append(container);
    fixture.views[0]!.mount(container, new AbortController().signal);

    await waitFor(() => !!container.querySelector(".lh-coach-read-or-listen__passage"), "the passage flow from the on-mount read");
    assert.ok(container.textContent?.includes("Read this passage"));
  } finally {
    fixture.cleanup();
  }
});

test("an error shows its text and Retry, and Retry calls start-passage with a different request id", async () => {
  const fixture = frontendFixture();
  try {
    await setEnLevel(fixture.backend, 2);
    fixture.backend.agents.setError("The passage agent failed.");
    const container = fixture.document.createElement("div");
    fixture.document.body.append(container);
    fixture.views[0]!.mount(container, new AbortController().signal);

    await waitFor(() => container.textContent?.includes("The passage agent failed.") ?? false, "the error text");
    const retry = [...container.querySelectorAll("button")].find(button => button.textContent === "Retry");
    assert.ok(retry, "a Retry button is shown");

    const firstRequestId = fixture.backend.agents.sends[0]!.options.requestId;
    retry.click();
    await waitFor(() => fixture.backend.agents.sends.length === 2, "the retry sends again");
    assert.notEqual(fixture.backend.agents.sends[1]!.options.requestId, firstRequestId, "Retry uses a new request id");
  } finally {
    fixture.cleanup();
  }
});

function chooseAnswers(container: HTMLElement, document: Document, choices: number[]): void {
  const items = container.querySelectorAll(".lh-coach-passage-questions__item");
  assert.equal(items.length, choices.length);
  items.forEach((item, questionIndex) => {
    const radios = [...item.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    const radio = radios[choices[questionIndex]!]!;
    radio.checked = true;
    radio.dispatchEvent(new document.defaultView!.Event("change"));
  });
}

/** The graded-passage grading context, as the teaching-session path builds it. */
function gradingContext(input: PassagePayload, answer: PassageAnswer): PluginQuestionGradingContext {
  return {
    chatId: "chat-1",
    variant: "teach",
    contractVersion: 1,
    input: { question: "Read the passage.", payload: input },
    questionId: "question-1",
    answer,
    signal: new AbortController().signal,
  } as PluginQuestionGradingContext;
}

/** The history entries and learning headwords the learner record holds for one locale. */
function storeSnapshot(directory: string) {
  const store = LearnerStore.load(directory);
  return { passages: store.passages("en-US"), learning: [...store.learningWords("en-US")].sort() };
}

test("grading through the view writes the same history and learning words as gradeAnswer", async () => {
  const fixture = frontendFixture();
  try {
    await setEnLevel(fixture.backend, 2);
    fixture.backend.agents.setSeed(acceptedPassage());
    const container = fixture.document.createElement("div");
    fixture.document.body.append(container);
    fixture.views[0]!.mount(container, new AbortController().signal);
    await waitFor(() => !!container.querySelector(".lh-coach-read-or-listen__passage"), "the passage flow");

    chooseAnswers(container, fixture.document, [0, 1, 2]);
    const submit = [...container.querySelectorAll("button")].find(button => button.textContent === "Check answers");
    assert.ok(submit);
    submit.click();
    await waitFor(() => container.textContent?.includes("Score:") ?? false, "the graded result");
    const viewSnapshot = storeSnapshot(fixture.backend.dataDirectory);

    const teaching = passageAgentBackend();
    await setEnLevel(teaching, 2);
    teaching.passage.gradeAnswer!(gradingContext(acceptedPassage(), { choices: [0, 1, 2] }));
    const teachingSnapshot = storeSnapshot(teaching.dataDirectory);

    assert.deepEqual(viewSnapshot, teachingSnapshot);
    teaching.cleanup();
  } finally {
    fixture.cleanup();
  }
});
