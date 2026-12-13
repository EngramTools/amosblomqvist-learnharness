import type {
  PluginProblemEditorHandle,
  PluginProblemEditorProps,
  PluginProblemMountContext,
  PluginProblemProcessingOutcome,
  PluginProblemRenderer,
} from "learnharness-plugin-api";
import { isRecord } from "./json-record.ts";
import { mountReadAloudResult } from "./read-aloud-result-view.ts";
import { readReferenceAudio } from "./reference-audio-player.ts";
import { mountRecordingEditor, recordingOfValue } from "./recording-editor.ts";
import {
  PROBLEM_TYPE_ID,
  readWordReviewObservation,
  type WordReviewObservation,
  type WordReviewPayload,
  type WordReviewSubmission,
} from "./word-review-contract.ts";

type Call = (operation: string, input?: unknown) => Promise<unknown>;
type PlayAudio = (source: string) => Promise<void>;

const OPTION_COUNT = 4;

function recordingOfSubmission(submission: PluginProblemEditorProps<WordReviewPayload>["submission"]): string | undefined {
  return submission.status === "ready" ? recordingOfValue(submission.value) : undefined;
}

function selectedChoice(submission: PluginProblemEditorProps<WordReviewPayload>["submission"]): number | undefined {
  if (submission.status !== "ready" || !isRecord(submission.value)) return undefined;
  const choice = submission.value.choice;
  return typeof choice === "number" && Number.isInteger(choice) ? choice : undefined;
}

async function readOptions(call: Call, payload: WordReviewPayload): Promise<string[]> {
  const reply = await call("word-review-options", { language: payload.language, headword: payload.headword });
  if (!isRecord(reply) || !Array.isArray(reply.options)) throw new Error("The word review options are unavailable.");
  const options = reply.options.filter((option): option is string => typeof option === "string");
  if (options.length !== OPTION_COUNT) throw new Error("The word review options are unavailable.");
  return options;
}

async function readMeaning(call: Call, payload: WordReviewPayload): Promise<string | undefined> {
  const reply = await call("lookup-word", { locale: payload.language, word: payload.headword });
  if (!isRecord(reply) || reply.status !== "found" || !Array.isArray(reply.glosses)) return undefined;
  const glosses = reply.glosses.filter((gloss): gloss is string => typeof gloss === "string");
  return glosses.length ? glosses.join("; ") : undefined;
}

function playInBrowser(document: Document, source: string): Promise<void> {
  const audio = new (document.defaultView as unknown as { Audio: new (src: string) => HTMLAudioElement }).Audio(source);
  return audio.play();
}

function mountPlay(container: HTMLElement, payload: WordReviewPayload, call: Call, playAudio?: PlayAudio): void {
  const document = container.ownerDocument;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "lh-coach-word-review__play";
  button.textContent = "Play";
  const status = document.createElement("span");
  status.className = "lh-coach-word-review__play-status";
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const reply = readReferenceAudio(await call("get-reference-audio", { text: payload.headword, locale: payload.language }));
      if (reply.status === "unavailable") {
        status.textContent = reply.reason;
        return;
      }
      status.textContent = "";
      const source = `data:${reply.contentType};base64,${reply.audioBase64}`;
      await (playAudio ?? (source => playInBrowser(document, source)))(source);
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "The reference audio could not be played.";
    } finally {
      button.disabled = false;
    }
  });
  container.append(button, status);
}

function mountMeaningEditor(
  container: HTMLElement,
  context: PluginProblemEditorProps<WordReviewPayload>,
  options: string[],
  call: Call,
  playAudio?: PlayAudio,
): PluginProblemEditorHandle {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-word-review";
  const prompt = document.createElement("p");
  prompt.className = "lh-coach-word-review__prompt";
  if (context.input.payload.direction === "hear-meaning") {
    mountPlay(prompt, context.input.payload, call, playAudio);
  } else {
    prompt.lang = context.input.payload.language;
    prompt.textContent = context.input.payload.headword;
  }
  root.append(prompt);
  const list = document.createElement("div");
  list.className = "lh-coach-word-review__options";
  const buttons = options.map((gloss, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "lh-coach-word-review__option";
    button.textContent = gloss;
    button.addEventListener("click", () => context.onChange({ status: "ready", value: { choice: index } }));
    return button;
  });
  list.append(...buttons);
  root.append(list);
  container.append(root);
  const render = (choice: number | undefined, active: boolean) => {
    for (const [index, button] of buttons.entries()) {
      button.disabled = !active;
      button.classList.toggle("lh-coach-word-review__option--selected", index === choice);
    }
  };
  render(selectedChoice(context.submission), context.active);
  return {
    update(next) {
      render(selectedChoice(next.submission), next.active);
    },
    focus() {
      buttons[0]?.focus();
    },
    dispose() {
      root.remove();
    },
  };
}

function mountSayEditor(container: HTMLElement, context: PluginProblemEditorProps<WordReviewPayload>, meaning: string | undefined): PluginProblemEditorHandle {
  const document = container.ownerDocument;
  const prompt = document.createElement("p");
  prompt.className = "lh-coach-word-review__meaning";
  prompt.textContent = meaning ?? "No meaning available.";
  container.append(prompt);
  const handle = mountRecordingEditor(container, {
    recording: recordingOfSubmission(context.submission),
    active: context.active,
    onChange(recording) {
      context.onChange(recording !== undefined ? { status: "ready", value: { recording } } : { status: "empty" });
    },
  });
  return {
    update(next) {
      const recording = next.submission.status === "ready" ? recordingOfSubmission(next.submission) ?? null
        : next.submission.status === "empty" ? null : undefined;
      handle.update({ recording, active: next.active });
    },
    focus() {
      handle.focus();
    },
    dispose() {
      handle.dispose();
      prompt.remove();
    },
  };
}

function reviewText(observation: WordReviewObservation | undefined): string {
  const due = observation?.review.due ?? null;
  return due === null ? "No next review was recorded." : `Next review: ${new Date(due).toISOString().slice(0, 10)}`;
}

function mountSubmitted(container: HTMLElement, context: PluginProblemMountContext<WordReviewPayload> & {
  readonly submission: WordReviewSubmission;
  readonly processing?: PluginProblemProcessingOutcome;
}): void {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-word-review";
  container.append(root);
  const observation = context.processing && "result" in context.processing
    ? readWordReviewObservation(context.processing.result)
    : undefined;
  if (context.processing && "error" in context.processing) {
    const error = document.createElement("p");
    error.className = "lh-coach-read-aloud__prose";
    error.textContent = context.processing.error;
    root.append(error);
    return;
  }
  if (!observation || (context.input.payload.direction === "say-word" ? !observation.result : observation.correct === undefined)) {
    const unavailable = document.createElement("p");
    unavailable.className = "lh-coach-word-review__result";
    unavailable.textContent = "The word review result is unavailable.";
    root.append(unavailable);
  } else if (context.input.payload.direction === "say-word") {
    if (observation.result) mountReadAloudResult(root, { result: observation.result });
  } else {
    const result = document.createElement("p");
    result.className = "lh-coach-word-review__result";
    result.textContent = observation.correct === true ? "Correct" : "Not correct";
    root.append(result);
  }
  const review = document.createElement("p");
  review.className = "lh-coach-word-review__review";
  review.textContent = reviewText(observation);
  root.append(review);
}

/** The practice problem renderer: meaning options or a recording editor, then the result and next due date. */
export function wordReviewRenderer(call: Call, playAudio?: PlayAudio) {
  return {
    id: PROBLEM_TYPE_ID,
    supportedContractVersions: [1],
    async mountSubmissionEditor(container: HTMLElement, context: PluginProblemEditorProps<WordReviewPayload>) {
      const payload = context.input.payload;
      if (payload.direction === "say-word") return mountSayEditor(container, context, await readMeaning(call, payload));
      return mountMeaningEditor(container, context, await readOptions(call, payload), call, playAudio);
    },
    mountSubmitted,
  } satisfies PluginProblemRenderer<WordReviewPayload, WordReviewSubmission>;
}
