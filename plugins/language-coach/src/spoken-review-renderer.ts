import type {
  PluginProblemEditorProps,
  PluginProblemMountContext,
  PluginProblemProcessingOutcome,
  PluginProblemRenderer,
} from "learnharness-plugin-api";
import type { ReadAloudAnswer } from "./read-aloud-contract.ts";
import { mountReadAloudResult } from "./read-aloud-result-view.ts";
import { clipSaver, mountRecordingEditor, recordingOfValue } from "./recording-editor.ts";
import {
  PROBLEM_TYPE_ID,
  readSpokenReviewObservation,
  type SpokenReviewObservation,
  type SpokenReviewPayload,
} from "./spoken-review-contract.ts";

type Call = (operation: string, input?: unknown) => Promise<unknown>;

function recordingOfSubmission(submission: PluginProblemEditorProps<SpokenReviewPayload>["submission"]): string | undefined {
  return submission.status === "ready" ? recordingOfValue(submission.value) : undefined;
}

function mountSubmissionEditor(container: HTMLElement, context: PluginProblemEditorProps<SpokenReviewPayload>, call: Call) {
  const prompt = container.ownerDocument.createElement("p");
  prompt.className = "lh-coach-read-aloud-question__text";
  prompt.lang = context.input.payload.language;
  prompt.textContent = context.input.payload.text;
  container.append(prompt);
  const handle = mountRecordingEditor(container, {
    recording: recordingOfSubmission(context.submission),
    active: context.active,
    save: clipSaver(call),
    onChange(recording) {
      context.onChange(recording !== undefined ? { status: "ready", value: { recording } } : { status: "empty" });
    },
  });
  return {
    update(next: { submission: PluginProblemEditorProps<SpokenReviewPayload>["submission"]; active: boolean }) {
      const recording = next.submission.status === "ready" ? recordingOfSubmission(next.submission) ?? null
        : next.submission.status === "empty" ? null : undefined;
      handle.update({ recording, active: next.active });
    },
    focus() {
      handle.focus();
    },
    dispose() {
      handle.dispose();
    },
  };
}

function reviewLine(document: Document, observation: SpokenReviewObservation | undefined): HTMLElement {
  const line = document.createElement("p");
  line.className = "lh-coach-spoken-review__review";
  const review = observation?.review;
  line.textContent = review?.rating && review.score !== null
    ? `Review: ${review.rating} · ${Math.round(review.score)}`
    : "Your recording was saved. No review rating was recorded.";
  return line;
}

function mountSubmitted(container: HTMLElement, context: PluginProblemMountContext<SpokenReviewPayload> & {
  readonly submission: ReadAloudAnswer;
  readonly processing?: PluginProblemProcessingOutcome;
}): void {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-spoken-review";
  container.append(root);
  if (context.processing && "error" in context.processing) {
    const unavailable = document.createElement("p");
    unavailable.className = "lh-coach-read-aloud__prose";
    unavailable.textContent = "Your recording was saved. The pronunciation assessment could not finish. No review rating was recorded.";
    root.append(unavailable);
    const reason = document.createElement("p");
    reason.className = "lh-coach-read-aloud__prose";
    reason.textContent = context.processing.error;
    root.append(reason);
    return;
  }
  const observation = context.processing && "result" in context.processing
    ? readSpokenReviewObservation(context.processing.result)
    : undefined;
  if (observation) mountReadAloudResult(root, { result: observation.result });
  root.append(reviewLine(document, observation));
}

export function spokenReviewRenderer(call: Call) {
  return {
    id: PROBLEM_TYPE_ID,
    supportedContractVersions: [1],
    mountSubmissionEditor: (container: HTMLElement, context: PluginProblemEditorProps<SpokenReviewPayload>) =>
      mountSubmissionEditor(container, context, call),
    mountSubmitted,
  } satisfies PluginProblemRenderer<SpokenReviewPayload, ReadAloudAnswer>;
}
