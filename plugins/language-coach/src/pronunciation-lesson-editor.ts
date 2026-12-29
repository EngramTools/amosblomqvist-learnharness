import type { PluginQuestionAnswerState, PluginQuestionEditorHandle, PluginQuestionEditorProps } from "learnharness-plugin-api";
import type { PronunciationLessonPayload } from "./pronunciation-lesson-contract.ts";

export function mountPronunciationLessonEditor(
  container: HTMLElement,
  props: PluginQuestionEditorProps<PronunciationLessonPayload>,
): PluginQuestionEditorHandle {
  if (props.signal.aborted) return { update() {}, focus() {}, dispose() {} };
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-lesson-editor";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "lh-coach-lesson-editor__done lh-coach-button lh-coach-button--primary";
  button.textContent = "Done reviewing";
  const status = document.createElement("p");
  status.className = "lh-coach-lesson-editor__status";
  root.append(button, status);
  container.append(root);

  let disposed = false;
  let active = props.active;
  let answer = props.answer;
  const publish = (state: PluginQuestionAnswerState) => {
    if (!disposed && active) props.onChange(state);
  };

  const sync = () => {
    button.disabled = !active;
    if (answer.status === "ready") status.textContent = "Ready to submit.";
    else status.textContent = active ? "Review the pairs, then continue." : "";
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    props.signal.removeEventListener("abort", dispose);
    button.removeEventListener("click", onDone);
    root.remove();
  };

  const onDone = () => {
    if (!active) return;
    answer = { status: "ready", value: { done: true } };
    publish(answer);
    status.textContent = "Ready to submit.";
  };

  button.addEventListener("click", onDone);
  props.signal.addEventListener("abort", dispose, { once: true });
  sync();

  return {
    update(next) {
      if (disposed) return;
      active = next.active;
      if (next.answer) answer = next.answer;
      sync();
    },
    focus() {
      if (!disposed) button.focus();
    },
    dispose,
  };
}