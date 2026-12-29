import type { PluginQuestionAnswerState, PluginQuestionEditorHandle, PluginQuestionEditorProps } from "learnharness-plugin-api";
import { clipSaver, mountRecordingEditor, recordingOfValue } from "./recording-editor.ts";

/** The recording a controlled answer state carries, when it is ready. */
function recordingOf(answer: PluginQuestionAnswerState): string | undefined {
  return answer.status === "ready" ? recordingOfValue(answer.value) : undefined;
}

/** The read-aloud answer editor: the shared recorder wired to the question answer state. */
export function mountReadAloudEditor(
  container: HTMLElement,
  props: PluginQuestionEditorProps,
  call: (operation: string, input?: unknown) => Promise<unknown>,
): PluginQuestionEditorHandle {
  const handle = mountRecordingEditor(container, {
    recording: recordingOf(props.answer),
    active: props.active,
    save: clipSaver(call),
    onChange(recording) {
      props.onChange(recording !== undefined ? { status: "ready", value: { recording } } : { status: "empty" });
    },
  });
  return {
    update(next) {
      if (next.answer.status === "empty") {
        handle.update({ recording: null, active: next.active });
        return;
      }
      const recording = recordingOf(next.answer);
      handle.update(recording === undefined ? { active: next.active } : { recording, active: next.active });
    },
    focus() {
      handle.focus();
    },
    dispose() {
      handle.dispose();
    },
  };
}
