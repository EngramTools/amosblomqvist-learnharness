import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { parseHTML } from "linkedom";
import type {
  PluginAgentDefinition,
  PluginAgentInputOptions,
  PluginBackendContext,
  PluginFrontendContext,
  PluginQuestionTypeDefinition,
} from "learnharness-plugin-api";
import { activate as activateBackend } from "../../src/backend.ts";
import { activate as activateFrontend } from "../../src/main.ts";
import type { PassagePayload } from "../../src/passage-contract.ts";
import { PASSAGE_EN_VOCAB, PASSAGE_ZH_GLOSSES, PASSAGE_ZH_VOCAB } from "../fixtures/passage-vocab.ts";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });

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
  // A test arms a step to throw once, as a failing host call would.
  const failOnce = { register: false, create: false };
  const failIfArmed = (step: keyof typeof failOnce) => {
    if (!failOnce[step]) return;
    failOnce[step] = false;
    throw new Error(`${step} failed`);
  };

  // The host stores a tool result as { role: "toolResult", toolName, details, isError } (a rejection carries details {}).
  const recordToolResult = (id: string, details: unknown, result: { isError?: boolean; toolName?: string } = {}) => {
    const session = sessions.get(id);
    session?.messages.push({ role: "toolResult", toolCallId: `tool-${session.messages.length}`, toolName: result.toolName ?? "submit_passage", content: [], details, isError: result.isError ?? false, timestamp: 0 });
  };

  const service = {
    register(definition: PluginAgentDefinition) {
      failIfArmed("register");
      registrations.push(definition);
      return () => {};
    },
    create(definitionId: string): Session {
      failIfArmed("create");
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
    // The host makes the session running before send resolves; an errored fake session keeps its error.
    async send(id: string, text: string, options: PluginAgentInputOptions) {
      sends.push({ id, text, options });
      const session = sessions.get(id);
      if (session && session.error === undefined) session.status = "running";
      return session;
    },
    get(id: string) {
      const session = sessions.get(id);
      if (!session) throw new Error(`Plugin agent session not found: ${id}`);
      return session;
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

  return { service, registrations, creates, sends, sessions, failOnce, recordToolResult, setSeed: (payload?: PassagePayload) => { seedOnCreate = payload; }, setError: (message?: string) => { errorOnCreate = message; } };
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

export type BackendOptions = { cheap?: boolean; listen?: boolean };

/** A backend activated over the fixture vocabulary with fake agents, catalog and events. */
export function passageAgentBackend(options: BackendOptions = {}) {
  const { directory, dataDirectory } = passageFixture();
  // Azure speech configured: the scheduler may pick listen-first.
  if (options.listen) fs.writeFileSync(path.join(dataDirectory, "settings.json"), JSON.stringify({ azureSpeechKey: "test-key", azureRegion: "eastus" }));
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
    get catalogCalls() { return catalogCalls; },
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
export function frontendFixture() {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const backend = passageAgentBackend();
  const actions: Array<{ id: string; run: (context: unknown) => void | Promise<void> }> = [];
  const placements: unknown[] = [];
  const views: Array<{ id: string; name: string; mount: (container: HTMLElement, signal: AbortSignal) => void | (() => void) }> = [];
  const openedViews: string[] = [];
  const calls: string[] = [];
  let listener: ((event: { pluginId: string; topic: string; data?: unknown }) => void) | undefined;

  const ctx = {
    call: (name: string, input?: unknown) => {
      calls.push(name);
      return backend.call(name, input);
    },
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

  const frontendCleanup = activateFrontend(ctx, { playAudio: () => Promise.resolve() });

  return {
    document,
    backend,
    actions,
    placements,
    views,
    openedViews,
    calls,
    /** Mounts the read-or-listen view into a fresh container. */
    mountView() {
      const container = document.createElement("div");
      document.body.append(container);
      views[0]!.mount(container, new AbortController().signal);
      return container;
    },
    notify(topic: string, data?: unknown) {
      listener?.({ pluginId: "language-coach", topic, data });
    },
    cleanup() {
      frontendCleanup();
      backend.cleanup();
    },
  };
}

/** Runs a test body against a fresh passage-agent backend, cleaning it up afterwards. */
export async function withBackend(body: (backend: PassageAgentBackend) => Promise<void>, options: BackendOptions = {}): Promise<void> {
  const backend = passageAgentBackend(options);
  try {
    await body(backend);
  } finally {
    backend.cleanup();
  }
}

/** Runs a test body against the real frontend entry over a fresh backend, cleaning both up afterwards. */
export async function withFixture(body: (fixture: FrontendFixture) => Promise<void>): Promise<void> {
  const fixture = frontendFixture();
  try {
    await body(fixture);
  } finally {
    fixture.cleanup();
  }
}


export type PassageAgentBackend = ReturnType<typeof passageAgentBackend>;
export type FrontendFixture = ReturnType<typeof frontendFixture>;
