import type { PluginFrontendContext } from "learnharness-plugin-api";
import { isRecord } from "./json-record.ts";
import { mountLevelPicker } from "./level-picker-view.ts";
import type { NeedsLevel, PassagePayload, PassageResult } from "./passage-contract.ts";
import { mountPassagePlay, mountPassageQuestions, mountPassageResult, mountPassageText } from "./passage-flow-view.ts";
import { mountPassageSpeakingOffer } from "./passage-speaking-view.ts";

export type ReadOrListenContext = Pick<PluginFrontendContext, "call" | "onNotification">;
export type ReadOrListenOptions = { playAudio?: (source: string) => Promise<void> };

const WRITING_TEXT = "Writing a passage…";
const STOPPED_TEXT = "The passage agent stopped without writing a passage.";
/** Agent states in which a run without an accepted passage will not produce one. Host send makes a session running before start-passage returns. */
const ENDED_STATUSES = new Set(["idle", "interrupted", "waiting"]);

/** The error to show for an agent reply without a passage: its own error, or the stopped message once the run has ended. */
function replyError(reply: Record<string, unknown>): string | undefined {
  if (typeof reply.error === "string") return reply.error;
  return typeof reply.status === "string" && ENDED_STATUSES.has(reply.status) ? STOPPED_TEXT : undefined;
}

/** The message of a thrown error, or the fallback for anything else. */
function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** The level choices in a start-passage reply that started nothing for want of a working level. */
function neededLevel(reply: unknown): NeedsLevel["needsLevel"] | undefined {
  return isRecord(reply) && isRecord(reply.needsLevel) ? reply.needsLevel as NeedsLevel["needsLevel"] : undefined;
}

/** The agent id in a start-passage reply; throws when there is none. */
function startedAgentId(reply: unknown): string {
  const id = isRecord(reply) ? reply.id : undefined;
  if (typeof id !== "string") throw new Error("Read or listen could not start.");
  return id;
}

/** What a passage stage renders inside: the frontend calls, the audio option and the view's signal. */
type StageEnvironment = { ctx: ReadOrListenContext; options: ReadOrListenOptions; signal: AbortSignal };

/** A fresh request id for each start, so a Retry never reuses an already-accepted run. */
function nextRequestId(counter: { value: number }): string {
  counter.value += 1;
  return `read-or-listen-${counter.value}-${crypto.randomUUID()}`;
}

/** The graded-passage answer flow rendered inside the read-or-listen view: read/listen, three questions, then the result. */
function mountPassageStage(
  container: HTMLElement,
  passage: { agentId: string; payload: PassagePayload },
  { ctx, options, signal }: StageEnvironment,
): () => void {
  const { agentId, payload } = passage;
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-read-or-listen__passage";
  container.append(root);

  const stage = document.createElement("div");
  root.append(stage);
  const disposers: (() => void)[] = [];

  const body = document.createElement("div");
  stage.append(body);
  if (payload.mode === "listen-first") {
    disposers.push(mountPassagePlay(body, { call: ctx.call, language: payload.language, text: payload.text, playAudio: options.playAudio }));
  } else {
    disposers.push(mountPassageText(body, {
      call: ctx.call,
      language: payload.language,
      text: payload.text,
      plannedWords: payload.plannedWords,
      highlightPlanned: false,
      signal,
    }));
  }

  const controls = document.createElement("div");
  stage.append(controls);
  let choices: Array<number | null> = payload.questions.map(() => null);
  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "lh-coach-button lh-coach-button--primary";
  submit.textContent = "Check answers";
  submit.disabled = true;
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const questions = mountPassageQuestions(controls, payload.questions, next => {
    choices = next;
    submit.disabled = next.includes(null);
  }, { active: true });
  controls.append(submit, status);

  const answered = document.createElement("div");
  answered.className = "lh-coach-read-or-listen__result";
  let finished = false;

  const showAnswered = (result: PassageResult) => {
    finished = true;
    for (const dispose of disposers.splice(0).reverse()) dispose();
    questions.dispose();
    stage.remove();
    disposers.push(mountPassageResult(answered, result));
    disposers.push(mountPassageText(answered, {
      call: ctx.call,
      language: payload.language,
      text: payload.text,
      plannedWords: payload.plannedWords,
      highlightPlanned: true,
      signal,
    }));
    disposers.push(mountPassagePlay(answered, { call: ctx.call, language: payload.language, text: payload.text, playAudio: options.playAudio }));
    if (result.status === "ok") {
      disposers.push(mountPassageSpeakingOffer(answered, { call: ctx.call, locale: payload.language, plannedWords: result.plannedWords, signal }));
    }
    root.append(answered);
  };

  submit.addEventListener("click", () => {
    if (submit.disabled || finished) return;
    submit.disabled = true;
    status.textContent = "Checking…";
    // The backend grades the passage it accepted for this agent; the payload never travels back.
    void ctx.call("grade-passage-answer", { id: agentId, answer: { choices } }).then(result => {
      showAnswered(result as PassageResult);
    }, error => {
      status.textContent = error instanceof Error ? error.message : "The answers could not be graded.";
      submit.disabled = false;
    });
  });

  return () => {
    for (const dispose of disposers.splice(0).reverse()) dispose();
    root.remove();
  };
}

/** The read-or-listen view: start a passage agent, show its progress, and run the passage flow once accepted. */
export function mountReadOrListenView(
  container: HTMLElement,
  ctx: ReadOrListenContext,
  signal: AbortSignal,
  options: ReadOrListenOptions = {},
): () => void {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-read-or-listen";
  container.append(root);

  let live = true;
  let agentId: string | undefined;
  // The agent whose passage is on screen: later replies for it leave the learner's answers and result alone.
  let shownAgent: string | undefined;
  let disposeStage: (() => void) | undefined;
  const counter = { value: 0 };

  const replaceStage = (render: () => void) => {
    disposeStage?.();
    disposeStage = undefined;
    root.replaceChildren();
    render();
  };

  const showWriting = () => {
    replaceStage(() => {
      const status = document.createElement("p");
      status.className = "lh-coach-read-or-listen__status";
      status.setAttribute("role", "status");
      status.textContent = WRITING_TEXT;
      root.append(status);
    });
  };

  const showError = (message: string, retry: () => void) => {
    replaceStage(() => {
      const notice = document.createElement("p");
      notice.className = "lh-coach-read-or-listen__error";
      notice.setAttribute("role", "alert");
      notice.textContent = message;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "lh-coach-button";
      button.textContent = "Retry";
      button.addEventListener("click", retry);
      root.append(notice, button);
      disposeStage = () => button.removeEventListener("click", retry);
    });
  };

  const showLevelPicker = (needed: NeedsLevel["needsLevel"]) => {
    replaceStage(() => {
      disposeStage = mountLevelPicker(root, { call: ctx.call, ...needed, onSaved: () => void start() });
    });
  };

  const showPassage = (id: string, payload: PassagePayload) => {
    shownAgent = id;
    replaceStage(() => { disposeStage = mountPassageStage(root, { agentId: id, payload }, { ctx, options, signal }); });
  };

  const isCurrentAgent = (id: string) => live && id === agentId;

  // A reply counts only while its agent is still the current one and its passage is not already on screen.
  const applyAgent = (id: string, reply: unknown) => {
    if (!isCurrentAgent(id) || shownAgent === id) return;
    const record = isRecord(reply) ? reply : {};
    const error = replyError(record);
    if (isRecord(record.passage)) showPassage(id, record.passage as unknown as PassagePayload);
    else if (error === undefined) showWriting();
    else showError(error, () => void start());
  };

  const refresh = async () => {
    const id = agentId;
    if (!id) return;
    try {
      applyAgent(id, await ctx.call("get-passage-agent", { id }));
    } catch (error) {
      if (isCurrentAgent(id)) showError(errorMessage(error, "Read or listen could not be read."), () => void start());
    }
  };

  // Only the latest start may set the agent: an earlier start that resolves late is ignored.
  let currentRequest: string | undefined;
  const isCurrent = (requestId: string) => live && requestId === currentRequest;

  const start = async () => {
    const requestId = nextRequestId(counter);
    currentRequest = requestId;
    agentId = undefined;
    shownAgent = undefined;
    showWriting();
    try {
      const reply = await ctx.call("start-passage", { requestId });
      if (!isCurrent(requestId)) return;
      const needed = neededLevel(reply);
      if (needed) return showLevelPicker(needed);
      agentId = startedAgentId(reply);
      await refresh();
    } catch (error) {
      if (isCurrent(requestId)) showError(errorMessage(error, "Read or listen could not start."), () => void start());
    }
  };

  const offNotification = ctx.onNotification(event => {
    if (event.topic !== "passage-ready" && event.topic !== "agents-changed") return;
    void refresh();
  });

  void start();

  return () => {
    live = false;
    offNotification();
    disposeStage?.();
    root.remove();
  };
}
