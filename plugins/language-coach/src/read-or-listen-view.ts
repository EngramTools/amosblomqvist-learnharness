import type { PluginFrontendContext } from "learnharness-plugin-api";
import { isRecord } from "./json-record.ts";
import type { PassagePayload, PassageResult } from "./passage-contract.ts";
import { mountPassagePlay, mountPassageQuestions, mountPassageResult, mountPassageText } from "./passage-flow-view.ts";

export type ReadOrListenContext = Pick<PluginFrontendContext, "call" | "onNotification">;
export type ReadOrListenOptions = { playAudio?: (source: string) => Promise<void> };

const WRITING_TEXT = "Writing a passage…";

/** A fresh request id for each start, so a Retry never reuses an already-accepted run. */
function nextRequestId(counter: { value: number }): string {
  counter.value += 1;
  return `read-or-listen-${counter.value}-${crypto.randomUUID()}`;
}

/** The graded-passage answer flow rendered inside the read-or-listen view: read/listen, three questions, then the result. */
function mountPassageStage(
  container: HTMLElement,
  payload: PassagePayload,
  ctx: ReadOrListenContext,
  options: ReadOrListenOptions,
  signal: AbortSignal,
): () => void {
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
    root.append(answered);
  };

  submit.addEventListener("click", () => {
    if (submit.disabled || finished) return;
    submit.disabled = true;
    status.textContent = "Checking…";
    void ctx.call("grade-passage-answer", { payload, answer: { choices } }).then(result => {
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
      button.textContent = "Retry";
      button.addEventListener("click", retry);
      root.append(notice, button);
      disposeStage = () => button.removeEventListener("click", retry);
    });
  };

  const applyAgent = (reply: unknown) => {
    if (!live) return;
    if (isRecord(reply) && isRecord(reply.passage)) {
      const payload = reply.passage as unknown as PassagePayload;
      replaceStage(() => { disposeStage = mountPassageStage(root, payload, ctx, options, signal); });
      return;
    }
    if (isRecord(reply) && typeof reply.error === "string") {
      showError(reply.error, () => void start());
      return;
    }
    showWriting();
  };

  const refresh = async () => {
    if (!agentId) return;
    try {
      applyAgent(await ctx.call("get-passage-agent", { id: agentId }));
    } catch (error) {
      showError(error instanceof Error ? error.message : "Read or listen could not be read.", () => void start());
    }
  };

  const start = async () => {
    const requestId = nextRequestId(counter);
    showWriting();
    try {
      const reply = await ctx.call("start-passage", { requestId });
      agentId = isRecord(reply) && typeof reply.id === "string" ? reply.id : undefined;
      if (!agentId) throw new Error("Read or listen could not start.");
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : "Read or listen could not start.", () => void start());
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
