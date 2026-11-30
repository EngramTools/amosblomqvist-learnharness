import type { PluginQuestionAnswerState, PluginQuestionEditorHandle, PluginQuestionEditorProps } from "learnharness-plugin-api";
import { recordFromUserMedia, stopTracks } from "./recorder.ts";

type BytesToBase64 = (bytes: Uint8Array) => string;

const READY = "The recording is ready. Submit to see your pronunciation results.";
const RECORDING = "Recording…";
const NEEDS_RECORDING = "Record yourself reading the text before submitting.";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** The recording a controlled answer state carries, when it is ready. */
function recordingOf(answer: PluginQuestionAnswerState): string | undefined {
  if (answer.status !== "ready") return undefined;
  const value = answer.value as { recording?: unknown } | undefined;
  return value !== null && typeof value === "object" && typeof value.recording === "string" ? value.recording : undefined;
}

/** The read-aloud answer editor: one Record button, a status line, controlled publishing. */
export function mountReadAloudEditor(container: HTMLElement, props: PluginQuestionEditorProps): PluginQuestionEditorHandle {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-read-aloud-editor";
  container.append(root);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "lh-coach-read-aloud-editor__record";
  button.textContent = "Record";
  const status = document.createElement("div");
  status.className = "lh-coach-read-aloud-editor__status";
  status.setAttribute("role", "status");
  status.textContent = NEEDS_RECORDING;
  root.append(button, status);

  let recording = recordingOf(props.answer);
  let live = true;
  let active = props.active;
  button.disabled = !active;
  let capturing: Promise<Uint8Array> | undefined;
  let stream: MediaStream | undefined;

  const publish = (state: "empty" | "ready") => {
    props.onChange(state === "ready" && recording !== undefined
      ? { status: "ready", value: { recording } }
      : { status: "empty" });
  };

  const stopTracksIfOpen = () => {
    if (stream) stopTracks(stream);
    stream = undefined;
  };

  const capture = async () => {
    button.disabled = true;
    status.textContent = RECORDING;
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
    // Disposal may land while permission is pending: release the mic and never start recording.
    if (!live) {
      stopTracks(stream);
      stream = undefined;
      return;
    }
    capturing = recordFromUserMedia(() => Promise.resolve(stream!));
    const wav = await capturing;
    capturing = undefined;
    stopTracksIfOpen();
    if (!live) return;
    recording = bytesToBase64(wav);
    button.disabled = false;
    button.textContent = "Record again";
    status.textContent = READY;
    publish("ready");
  };

  const fail = (error: unknown) => {
    capturing = undefined;
    stopTracksIfOpen();
    button.disabled = !active;
    if (!live) return;
    status.textContent = error instanceof Error ? error.message : "The microphone could not be opened.";
  };

  button.addEventListener("click", () => {
    if (capturing || !active) return;
    // During a re-record the previous clip is no longer the answer.
    recording = undefined;
    publish("empty");
    capture().catch(fail);
  });

  publish(recording === undefined ? "empty" : "ready");

  return {
    update(next: { answer: PluginQuestionAnswerState; active: boolean }) {
      const adopted = recordingOf(next.answer);
      if (adopted !== undefined) recording = adopted;
      else if (next.answer.status === "empty") recording = undefined;
      active = next.active;
      if (!capturing) button.disabled = !active;
    },
    focus() {
      button.focus();
    },
    dispose() {
      live = false;
      stopTracksIfOpen();
      root.remove();
    },
  };
}
