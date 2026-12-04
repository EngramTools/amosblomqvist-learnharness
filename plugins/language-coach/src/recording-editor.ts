import { isRecord } from "./json-record.ts";
import { RECORDING_LIMIT_MS, startRecorder, stopTracks, type RecorderHandle } from "./recorder.ts";

type Phase = "idle" | "starting" | "recording" | "stopping";

/** The recording carried by a ready answer/submission value, if any. */
export function recordingOfValue(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.recording === "string" ? value.recording : undefined;
}

export type RecordingEditorProps = {
  /** The controlled clip, if one is already adopted. */
  recording?: string;
  active: boolean;
  onChange(recording: string | undefined): void;
};

export type RecordingEditorUpdate = {
  /** `undefined` keeps the current clip; `null` clears it. */
  recording?: string | null;
  active: boolean;
};

export type RecordingEditorHandle = {
  update(props: RecordingEditorUpdate): void;
  focus(): void;
  dispose(): void;
};

const READY = "The recording is ready. Submit to see your pronunciation results.";
const OPENING = "Waiting for the microphone…";
const RECORDING = `Recording… press Stop when you finish; it stops by itself after ${RECORDING_LIMIT_MS / 1000} seconds.`;
const ENCODING = "Encoding the recording…";
const MIC_FAILED = "The microphone could not be opened.";
const NEEDS_RECORDING = "Record yourself reading the text before submitting.";

type RecordingControls = {
  root: HTMLDivElement;
  record: HTMLButtonElement;
  stop: HTMLButtonElement;
  status: HTMLDivElement;
};

function buildControls(container: HTMLElement): RecordingControls {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-read-aloud-editor";
  const record = document.createElement("button");
  record.type = "button";
  record.className = "lh-coach-read-aloud-editor__record";
  const stop = document.createElement("button");
  stop.type = "button";
  stop.className = "lh-coach-read-aloud-editor__stop";
  stop.textContent = "Stop";
  const status = document.createElement("div");
  status.className = "lh-coach-read-aloud-editor__status";
  status.setAttribute("role", "status");
  const actions = document.createElement("div");
  actions.className = "lh-coach-read-aloud-editor__actions";
  actions.append(record, stop);
  root.append(actions, status);
  container.append(root);
  return { root, record, stop, status };
}

function statusMessage(phase: Phase, failure: string | undefined, recording: string | undefined): string {
  if (phase === "starting") return OPENING;
  if (phase === "recording") return RECORDING;
  if (phase === "stopping") return ENCODING;
  if (failure !== undefined) return failure;
  return recording === undefined ? NEEDS_RECORDING : READY;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** The shared Record/Stop editor for read-aloud questions and spoken reviews. */
export function mountRecordingEditor(container: HTMLElement, props: RecordingEditorProps): RecordingEditorHandle {
  const { root, record, stop, status } = buildControls(container);
  let recording = props.recording;
  let live = true;
  let active = props.active;
  let phase: Phase = "idle";
  let failure: string | undefined;
  let recorder: RecorderHandle | undefined;
  let stream: MediaStream | undefined;

  const render = () => {
    record.disabled = !active || phase !== "idle";
    record.textContent = recording === undefined ? "Record" : "Record again";
    stop.disabled = phase !== "recording";
    status.textContent = statusMessage(phase, failure, recording);
  };

  const publish = () => {
    props.onChange(recording);
  };

  const releaseStream = () => {
    if (stream) stopTracks(stream);
    stream = undefined;
  };

  const fail = (error: unknown) => {
    recorder = undefined;
    releaseStream();
    phase = "idle";
    failure = error instanceof Error ? error.message : MIC_FAILED;
    if (live) render();
  };

  const finish = async () => {
    const current = recorder;
    if (!current || phase !== "recording") return;
    phase = "stopping";
    render();
    try {
      const wav = await current.stop();
      recorder = undefined;
      stream = undefined;
      phase = "idle";
      if (!live) return;
      recording = bytesToBase64(wav);
      render();
      publish();
    } catch (error) {
      fail(error);
    }
  };

  const begin = async () => {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
    // Disposal may land while permission is pending: release the mic and never start recording.
    if (!live) {
      releaseStream();
      return;
    }
    const handle = await startRecorder({ stream, onLimit: () => { void finish(); } });
    if (!live) {
      await handle.stop().catch(() => {});
      stream = undefined;
      return;
    }
    recorder = handle;
    phase = "recording";
    render();
  };

  record.addEventListener("click", () => {
    // `phase` also covers a second click while microphone permission is pending.
    if (phase !== "idle" || !active || !live) return;
    phase = "starting";
    failure = undefined;
    // During a re-record the previous clip is no longer the answer.
    recording = undefined;
    publish();
    render();
    begin().catch(fail);
  });
  stop.addEventListener("click", () => { void finish(); });

  render();
  publish();

  return {
    update(next) {
      if (next.recording !== undefined) recording = next.recording ?? undefined;
      active = next.active;
      render();
    },
    focus() {
      record.focus();
    },
    dispose() {
      live = false;
      void recorder?.stop().catch(() => {});
      releaseStream();
      root.remove();
    },
  };
}
