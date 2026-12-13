import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginQuestionGradingContext } from "learnharness-plugin-api";
import { isRecord } from "../src/json-record.ts";
import { LearnerStore } from "../src/learner-store.ts";
import { LEARNER_DATA_NOTICE } from "../src/learner-profile-tools.ts";
import { CHEAP_SLOT_MISSING, NO_ACCEPTED_PASSAGE, PASSAGE_NO_LEVEL } from "../src/passage-agent.ts";
import type { PassageAnswer, PassagePayload, PassageQuestion } from "../src/passage-contract.ts";
import { type FrontendFixture, type PassageAgentBackend, passageAgentBackend, withBackend, withFixture } from "./support/read-or-listen-fixture.ts";

/** Lets pending replies settle (a handful of timer turns). */
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

/** A literal message as a RegExp for assert.rejects. */
const literal = (message: string) => new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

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

test("start-passage registers one agent, creates one conversation and sends one prompt with the mode and interests", () => withBackend(async backend => {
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
}));

test("start-passage without a working level rejects with the placement message and registers nothing", () => withBackend(async backend => {
  await assert.rejects(() => backend.call("start-passage", { requestId: "r1" }), new RegExp(PASSAGE_NO_LEVEL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(backend.agents.registrations.length, 0);
  assert.equal(backend.catalogCalls, 0, "the catalog is never read without a level");
}));

test("start-passage without a cheap slot rejects with the configure message", () => withBackend(async backend => {
  await setEnLevel(backend, 2);
  await assert.rejects(() => backend.call("start-passage", { requestId: "r1" }), new RegExp(CHEAP_SLOT_MISSING.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(backend.agents.registrations.length, 0);
  assert.equal(backend.agents.creates.length, 0);
}, { cheap: false }));

test("with no saved interests the prompt asks for everyday life", () => withBackend(async backend => {
  await setEnLevel(backend, 2);
  await backend.call("start-passage", { requestId: "r1" });
  assert.ok(backend.agents.sends[0]!.text.includes("everyday life"), backend.agents.sends[0]!.text);
}));

test("the agent's learner_profile tool result starts with the learner-data notice", () => withBackend(async backend => {
  await setEnLevel(backend, 2, ["travel"]);
  await backend.call("start-passage", { requestId: "r1" });
  const definition = backend.agents.registrations[0]!;
  const profile = definition.tools!.find(tool => tool.name === "learner_profile")!;
  if (typeof profile.execute !== "function") throw new Error("learner_profile is not executable.");
  const result = await profile.execute("tool-call-1", {}, undefined);
  assert.ok(toolText(result.content).startsWith(LEARNER_DATA_NOTICE), toolText(result.content));
}));

test("submit_passage rejects a failing passage, accepts a valid one and stores it for get-passage-agent", () => withBackend(async backend => {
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
}));

test("submit_passage rejects a payload whose mode differs from the scheduled mode", () => withBackend(async backend => {
  await setEnLevel(backend, 2);
  await backend.call("start-passage", { requestId: "r1" });
  const definition = backend.agents.registrations[0]!;
  const submit = definition.tools!.find(tool => tool.name === "submit_passage")!;
  if (typeof submit.execute !== "function") throw new Error("submit_passage is not executable.");
  const result = await submit.execute("tool-call-1", { ...acceptedPassage(), mode: "listen-first" }, undefined);
  assert.equal(result.isError, true);
  assert.ok(toolText(result.content).includes("The next passage must be read-first (scheduled by the plugin)."));
}));

test("activating registers the action, the practice top-bar placement and the view, and running opens the view", () => withFixture(async fixture => {
  assert.equal(fixture.actions.length, 1);
  assert.equal(fixture.actions[0]!.id, "read-or-listen");
  assert.deepEqual(fixture.placements[0], { id: "read-or-listen-top-bar", actionId: "read-or-listen", location: "top-bar", sessions: ["practice"] });
  assert.equal(fixture.views.length, 1);
  assert.equal(fixture.views[0]!.id, "read-or-listen");
  assert.equal(fixture.views[0]!.name, "Read or listen");

  fixture.actions[0]!.run({});
  assert.deepEqual(fixture.openedViews, ["read-or-listen"]);
}));

test("the view shows \"Writing a passage…\", then the passage flow after passage-ready", () => withFixture(async fixture => {
  await setEnLevel(fixture.backend, 2, ["travel"]);
  const container = fixture.document.createElement("div");
  fixture.document.body.append(container);
  fixture.views[0]!.mount(container, new AbortController().signal);

  await waitFor(() => container.textContent?.includes("Writing a passage…") ?? false, "the writing status");
  // The on-mount read has run and found no passage; only the notification can bring it in now.
  await waitFor(() => fixture.calls.includes("get-passage-agent"), "the on-mount read");
  await settle();
  assert.ok(!container.querySelector(".lh-coach-read-or-listen__passage"), "no passage flow yet");

  const agentId = fixture.backend.agents.creates[0]!.snapshot.id;
  fixture.backend.agents.recordToolResult(agentId, acceptedPassage());
  await settle();
  assert.ok(!container.querySelector(".lh-coach-read-or-listen__passage"), "the stored passage waits for the notification");
  fixture.notify("passage-ready");

  await waitFor(() => !!container.querySelector(".lh-coach-read-or-listen__passage"), "the passage flow");
  assert.ok(container.textContent?.includes("Read this passage"));
}));

test("if the notification is missed, the on-mount read still finds the passage", () => withFixture(async fixture => {
  await setEnLevel(fixture.backend, 2, ["travel"]);
  // The agent already accepted its passage before the view mounted; no notification is fired.
  fixture.backend.agents.setSeed(acceptedPassage());
  const container = fixture.document.createElement("div");
  fixture.document.body.append(container);
  fixture.views[0]!.mount(container, new AbortController().signal);

  await waitFor(() => !!container.querySelector(".lh-coach-read-or-listen__passage"), "the passage flow from the on-mount read");
  assert.ok(container.textContent?.includes("Read this passage"));
}));

test("an error shows its text and Retry, and Retry calls start-passage with a different request id", () => withFixture(async fixture => {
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
}));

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

test("grading through the view writes the same history and learning words as gradeAnswer", () => withFixture(async fixture => {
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
}));

test("concurrent start-passage calls with one requestId share one registration, conversation and prompt", () => withBackend(async backend => {
  await setEnLevel(backend, 2);
  const [first, second] = await Promise.all([
    backend.call("start-passage", { requestId: "r1" }),
    backend.call("start-passage", { requestId: "r1" }),
  ]);
  assert.equal(replyAgentId(first), replyAgentId(second), "both callers get the same agent");
  assert.equal(backend.agents.registrations.length, 1);
  assert.equal(backend.agents.creates.length, 1);
  assert.equal(backend.agents.sends.length, 1);
}));

test("a failed create or register releases the request id, so a retry with the same id starts the passage", () => withBackend(async backend => {
  await setEnLevel(backend, 2);
  backend.agents.failOnce.register = true;
  await assert.rejects(() => backend.call("start-passage", { requestId: "r1" }), /register failed/);
  assert.equal(backend.agents.sends.length, 0);
  const registered = await backend.call("start-passage", { requestId: "r1" });
  assert.equal(backend.agents.registrations.length, 1, "the agent is registered on the retry");
  assert.equal(backend.agents.sends[0]!.id, replyAgentId(registered));

  backend.agents.failOnce.create = true;
  await assert.rejects(() => backend.call("start-passage", { requestId: "r2" }), /create failed/);
  assert.equal(backend.agents.sends.length, 1, "nothing is sent for the failed create");
  const created = await backend.call("start-passage", { requestId: "r2" });
  assert.equal(backend.agents.creates.length, 2);
  assert.equal(backend.agents.sends.length, 2);
  assert.equal(backend.agents.sends[1]!.id, replyAgentId(created));
  assert.equal(backend.agents.registrations.length, 1, "still one registered agent");
}));

test("with listening available and no passage history the prompt asks for listen-first", () => withBackend(async backend => {
  await setEnLevel(backend, 2);
  await backend.call("start-passage", { requestId: "r1" });
  const prompt = backend.agents.sends[0]!.text;
  assert.ok(prompt.includes("listen-first") && !prompt.includes("read-first"), prompt);
}, { listen: true }));

test("get-passage-agent never returns a rejected submission or another tool's result as the passage", () => withBackend(async backend => {
  await setEnLevel(backend, 2);
  const agentId = replyAgentId(await backend.call("start-passage", { requestId: "r1" }));
  backend.agents.recordToolResult(agentId, { nextPassageMode: "read-first" }, { toolName: "learner_profile" });
  backend.agents.recordToolResult(agentId, {}, { isError: true });
  const pending = await backend.call("get-passage-agent", { id: agentId });
  assert.ok(isRecord(pending) && !("passage" in pending), JSON.stringify(pending));

  backend.agents.recordToolResult(agentId, acceptedPassage());
  const ready = await backend.call("get-passage-agent", { id: agentId });
  assert.ok(isRecord(ready));
  assert.deepEqual(ready.passage, acceptedPassage());
}));

test("grade-passage-answer grades the agent's accepted passage once and ignores a payload the caller sends", () => withBackend(async backend => {
  await setEnLevel(backend, 2);
  const answer = { choices: [0, 1, 2] };
  const waiting = replyAgentId(await backend.call("start-passage", { requestId: "r0" }));
  await assert.rejects(() => backend.call("grade-passage-answer", { id: waiting, answer }), literal(NO_ACCEPTED_PASSAGE));
  await assert.rejects(() => backend.call("grade-passage-answer", { id: "agent-404", answer }), /not found/);
  await assert.rejects(() => backend.call("grade-passage-answer", { payload: { language: "en-US" }, answer }), /Expected an agent id\./);
  assert.deepEqual(storeSnapshot(backend.dataDirectory), { passages: [], learning: [] }, "a rejected grade writes nothing");

  const agentId = replyAgentId(await backend.call("start-passage", { requestId: "r1" }));
  backend.agents.recordToolResult(agentId, acceptedPassage());
  const forged = { ...acceptedPassage(), plannedWords: ["ferry", "zebra"], mode: "listen-first" };
  const first = await backend.call("grade-passage-answer", { id: agentId, answer, payload: forged });
  const again = await backend.call("grade-passage-answer", { id: agentId, answer: { choices: [1, 1, 1] } });
  assert.deepEqual(again, first, "a repeat returns the first result");

  const stored = storeSnapshot(backend.dataDirectory);
  assert.deepEqual(stored.passages.map(entry => [entry.mode, entry.score]), [["read-first", 1]], "one history entry, for the stored passage");
  assert.deepEqual(stored.learning, ["cargo", "ferry", "harbor"]);
}));

/** A view whose agent has accepted the fixture passage, answered with every choice correct. */
async function answeredView(fixture: FrontendFixture, payload = acceptedPassage()): Promise<HTMLElement> {
  await setEnLevel(fixture.backend, 2);
  fixture.backend.agents.setSeed(payload);
  const container = fixture.mountView();
  await waitFor(() => !!container.querySelector(".lh-coach-read-or-listen__passage"), "the passage flow");
  chooseAnswers(container, fixture.document, [0, 1, 2]);
  return container;
}

/** The view's button with this label, if shown. */
function buttonLabelled(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(candidate => candidate.textContent === label);
}

test("a later agents-changed keeps the selected answers and the graded result, and nothing is graded twice", () => withFixture(async fixture => {
  const container = await answeredView(fixture);
  fixture.notify("agents-changed");
  await settle();
  const checked = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')].filter(radio => radio.checked).length;
  assert.equal(checked, 3, "the chosen answers are kept");
  assert.equal(buttonLabelled(container, "Check answers")?.disabled, false, "Check answers stays enabled");

  buttonLabelled(container, "Check answers")!.click();
  await waitFor(() => container.textContent?.includes("Score:") ?? false, "the graded result");
  fixture.notify("agents-changed");
  await settle();
  assert.ok(container.textContent?.includes("Score:"), "the result stays on screen");
  assert.equal(buttonLabelled(container, "Check answers"), undefined, "no second Check answers");
  assert.equal(storeSnapshot(fixture.backend.dataDirectory).passages.length, 1);
}));

test("after an ok grade the view offers the speaking step with the passage's planned words", () => withFixture(async fixture => {
  const container = await answeredView(fixture);
  buttonLabelled(container, "Check answers")!.click();
  await waitFor(() => !!container.querySelector(".lh-coach-speaking-offer__button"), "the speaking offer");
  container.querySelector<HTMLButtonElement>(".lh-coach-speaking-offer__button")!.click();
  assert.ok(container.textContent?.includes("Say: ferry"), "the first planned word's step is shown");
}));

test("a listen-first passage shows the play control and not the text before answering", () => withFixture(async fixture => {
  const container = await answeredView(fixture, { ...acceptedPassage(), mode: "listen-first" });
  assert.ok(buttonLabelled(container, "Play passage"), "the play control is shown");
  assert.ok(!container.textContent?.includes("water water"), "the passage text is hidden");
  assert.ok(!container.querySelector(".lh-coach-passage__text"), "no passage text element");
}));

test("a run that stops without a passage, or errors after mount, shows the message and Retry", () => withFixture(async fixture => {
  await setEnLevel(fixture.backend, 2);
  const container = fixture.mountView();
  await waitFor(() => fixture.backend.agents.sends.length === 1, "the first start");
  await settle();
  const first = fixture.backend.agents.sessions.get(fixture.backend.agents.sends[0]!.id)!;
  first.messages.push({ role: "assistant", content: [{ type: "text", text: "Here is a passage about travel." }] });
  first.status = "idle";
  fixture.notify("agents-changed");
  await waitFor(() => container.textContent?.includes("The passage agent stopped without writing a passage.") ?? false, "the stopped message");
  buttonLabelled(container, "Retry")!.click();

  await waitFor(() => fixture.backend.agents.sends.length === 2, "the retry start");
  await settle();
  assert.ok(container.textContent?.includes("Writing a passage…"), "a running retry shows the writing status");
  const second = fixture.backend.agents.sessions.get(fixture.backend.agents.sends[1]!.id)!;
  second.status = "error";
  second.error = "The model is unavailable.";
  fixture.notify("agents-changed");
  await waitFor(() => container.textContent?.includes("The model is unavailable.") ?? false, "the error after mount");
  assert.ok(buttonLabelled(container, "Retry"), "Retry is offered");
}));

type Hold = { when?: (input: unknown) => boolean; fail?: boolean };

/** Holds the next call of a backend handler that matches `when` until the returned release runs, as a slow reply
 *  would; with `fail` the held call then throws instead of answering. */
function holdNext(backend: PassageAgentBackend, name: string, hold: Hold = {}): () => void {
  const original = backend.handlers.get(name)!;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let holding = true;
  backend.handlers.set(name, async input => {
    if (!holding || !(hold.when?.(input) ?? true)) return original(input);
    holding = false;
    await held;
    if (hold.fail) throw new Error("The old agent could not be read.");
    return original(input);
  });
  return release;
}

/** A view whose first agent stopped without a passage, showing Retry; the next read of that agent is held. */
async function stoppedViewWithHeldRead(fixture: FrontendFixture, hold: Hold = {}) {
  await setEnLevel(fixture.backend, 2);
  const container = fixture.mountView();
  await waitFor(() => fixture.backend.agents.sends.length === 1, "the first start");
  await settle();
  const firstId = fixture.backend.agents.sends[0]!.id;
  fixture.backend.agents.sessions.get(firstId)!.status = "idle";
  fixture.notify("agents-changed");
  await waitFor(() => !!buttonLabelled(container, "Retry"), "Retry");
  const releaseRead = holdNext(fixture.backend, "get-passage-agent", { ...hold, when: input => isRecord(input) && input.id === firstId });
  fixture.notify("agents-changed");
  await settle();
  return { container, releaseRead };
}

/** The new start's writing status is on screen, with no error or Retry from the previous agent. */
function assertStillWriting(container: HTMLElement): void {
  assert.ok(container.textContent?.includes("Writing a passage…"), "the new start's writing status stays");
  assert.ok(!container.textContent?.includes("stopped without writing") && !container.textContent?.includes("could not be read"), container.textContent ?? "");
  assert.equal(buttonLabelled(container, "Retry"), undefined, "no Retry from the previous agent");
}

test("a reply for the previous agent arriving after Retry does not replace the new start", () => withFixture(async fixture => {
  const { container, releaseRead } = await stoppedViewWithHeldRead(fixture);
  buttonLabelled(container, "Retry")!.click();
  await waitFor(() => fixture.backend.agents.sends.length === 2, "the retry start");
  await settle();
  releaseRead();
  await settle();
  assertStillWriting(container);
}));

test("a failed read of the previous agent arriving after Retry does not replace the new start", () => withFixture(async fixture => {
  const { container, releaseRead } = await stoppedViewWithHeldRead(fixture, { fail: true });
  buttonLabelled(container, "Retry")!.click();
  await waitFor(() => fixture.backend.agents.sends.length === 2, "the retry start");
  await settle();
  releaseRead();
  await settle();
  assertStillWriting(container);
}));

test("a reply for the previous agent arriving while the Retry start is pending is ignored", () => withFixture(async fixture => {
  const { container, releaseRead } = await stoppedViewWithHeldRead(fixture);
  const releaseStart = holdNext(fixture.backend, "start-passage");
  buttonLabelled(container, "Retry")!.click();
  await settle();
  assert.equal(fixture.backend.agents.sends.length, 1, "the retry start is still pending");
  releaseRead();
  await settle();
  assertStillWriting(container);
  releaseStart();
  await waitFor(() => fixture.backend.agents.sends.length === 2, "the retry start");
  await settle();
  assertStillWriting(container);
}));
