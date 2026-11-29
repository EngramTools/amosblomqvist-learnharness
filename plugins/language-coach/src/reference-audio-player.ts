import type { CoachLocale } from "./judge-types.ts";
import type { ReferenceAudioResult } from "./reference-tts.ts";

export type ReferenceAudioSettings = { configured: boolean; region: string };

export type ReferenceAudioPlayerDeps = {
  call: (operation: string, input?: unknown) => Promise<unknown>;
  readInput: () => { text: string; locale: CoachLocale };
  button: HTMLButtonElement;
  status: HTMLParagraphElement;
  audio: HTMLAudioElement;
  isLive: () => boolean;
  /** Test seam; the browser plays a data URL through the audio element. */
  playAudio?: (source: string) => Promise<void>;
};

const MISSING_KEY = "Add an Azure Speech key in Language coach settings.";
const MISSING_REGION = "Add an Azure Speech region in Language coach settings.";
const CHECKING = "Checking the Azure Speech settings.";
const NEEDS_TEXT = "Enter the reference text before playing.";
const UNREADABLE = "The reference audio could not be read.";
const PLAYBACK_FAILED = "The reference audio could not be played.";
const LOADING = "Loading reference audio…";
const PLAYING = "Playing reference audio.";
const CACHED = "Playing cached reference audio.";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readOkReply(value: Record<string, unknown>): ReferenceAudioResult | undefined {
  const { audioBase64, contentType, voice, cached } = value;
  if (value.status !== "ok") return undefined;
  if (typeof audioBase64 !== "string" || !audioBase64) return undefined;
  if (typeof contentType !== "string" || typeof voice !== "string") return undefined;
  if (typeof cached !== "boolean") return undefined;
  return { status: "ok", audioBase64, contentType, voice, cached };
}

export function readReferenceAudio(value: unknown): ReferenceAudioResult {
  if (!record(value)) throw new Error(UNREADABLE);
  if (value.status === "unavailable" && typeof value.reason === "string") {
    return { status: "unavailable", reason: value.reason };
  }
  const reply = readOkReply(value);
  if (!reply) throw new Error(UNREADABLE);
  return reply;
}

function playInBrowser(audio: HTMLAudioElement, source: string): Promise<void> {
  audio.src = source;
  return typeof audio.play === "function" ? audio.play() : Promise.resolve();
}

/** One play at a time; a missing key or a failed synthesis disables the button with its reason. */
export function createReferenceAudioPlayer(deps: ReferenceAudioPlayerDeps) {
  const { button, status, audio } = deps;
  let configReason = "";
  let configKnown = false;
  let failureReason = "";
  let busy = false;
  let generation = 0;

  const show = (message: string, error = false) => {
    status.textContent = message;
    status.classList.toggle("lh-language-coach-settings__status-error", error);
  };

  const disable = (reason: string) => {
    button.disabled = true;
    show(reason, true);
  };

  const applyState = () => {
    const reason = configReason || failureReason;
    if (reason) disable(reason);
    // Without the loaded settings the Azure configuration is unknown, so Play stays off.
    else if (!configKnown) disable(CHECKING);
    else if (!busy) button.disabled = false;
  };

  const setAvailable = (settings: ReferenceAudioSettings) => {
    configKnown = true;
    configReason = !settings.configured ? MISSING_KEY : !settings.region ? MISSING_REGION : "";
    if (configReason) disable(configReason);
    else if (!failureReason) {
      show("");
      if (!busy) button.disabled = false;
    }
  };

  /** A changed text or language is a new attempt, so a previous failure no longer applies. */
  const reset = () => {
    generation++;
    busy = false;
    failureReason = "";
    show("");
    applyState();
  };

  const fail = (reason: string) => {
    failureReason = reason;
    disable(reason);
  };

  /** A reset or dispose supersedes a request; only the current one may report. */
  const isCurrent = (current: number) => deps.isLive() && current === generation;

  const present = async (result: ReferenceAudioResult, current: number): Promise<void> => {
    if (result.status === "unavailable") {
      fail(result.reason);
      return;
    }
    try {
      await (deps.playAudio ?? (source => playInBrowser(audio, source)))(
        `data:${result.contentType};base64,${result.audioBase64}`,
      );
    } catch {
      // The audio was synthesized and stays cached, so a blocked or failed playback is
      // reported without disabling Play until the next edit.
      if (isCurrent(current)) show(PLAYBACK_FAILED, true);
      return;
    }
    if (isCurrent(current)) show(result.cached ? CACHED : PLAYING);
  };

  /** The state is left to whoever superseded this request. */
  const settle = (current: number) => {
    if (current !== generation) return;
    busy = false;
    if (deps.isLive()) applyState();
  };

  const request = async (input: { text: string; locale: CoachLocale }, current: number) => {
    try {
      const result = readReferenceAudio(await deps.call("get-reference-audio", input));
      if (isCurrent(current)) await present(result, current);
    } catch (error) {
      if (isCurrent(current)) fail(error instanceof Error ? error.message : UNREADABLE);
    } finally {
      settle(current);
    }
  };

  const play = async () => {
    if (busy || button.disabled) return;
    const { text, locale } = deps.readInput();
    if (!text) {
      show(NEEDS_TEXT, true);
      return;
    }
    const current = generation;
    busy = true;
    failureReason = "";
    button.disabled = true;
    show(LOADING);
    await request({ text, locale }, current);
  };

  const dispose = () => {
    generation++;
    audio.removeAttribute("src");
    if (typeof audio.pause === "function") audio.pause();
  };

  return { play, reset, setAvailable, dispose };
}
