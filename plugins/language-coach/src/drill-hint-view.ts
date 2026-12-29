import type { DrillHintWord } from "./drill-hints.ts";
import { isRecord } from "./json-record.ts";
import type { CoachLocale } from "./judge-types.ts";
import { createReferenceAudioPlayer } from "./reference-audio-player.ts";

type DrillCall = (operation: string, input?: unknown) => Promise<unknown>;

type DrillHintOptions = { call: DrillCall; text: string; locale: CoachLocale; signal: AbortSignal };

function isHintWord(value: unknown): value is DrillHintWord {
  return isRecord(value) && typeof value.text === "string" && typeof value.pinyin === "string"
    && (value.meaning === undefined || typeof value.meaning === "string");
}

/** One word needs no label; several are told apart by their characters. */
function meaningLine(words: DrillHintWord[]): string {
  if (words.length === 1) return words[0]!.meaning ?? "";
  return words.flatMap(word => (word.meaning ? [`${word.text} ${word.meaning}`] : [])).join(" · ");
}

function hintLine(document: Document, part: "pinyin" | "meaning", text: string): HTMLParagraphElement {
  const line = document.createElement("p");
  line.className = `lh-coach-drill-hint__${part}`;
  line.textContent = text;
  return line;
}

function fill(root: HTMLElement, reply: unknown): void {
  if (!isRecord(reply) || !Array.isArray(reply.words)) return;
  const words = reply.words.filter(isHintWord);
  if (words.length === 0) return;
  const meaning = meaningLine(words);
  root.append(hintLine(root.ownerDocument, "pinyin", words.map(word => word.pinyin).join(" ")));
  if (meaning) root.append(hintLine(root.ownerDocument, "meaning", meaning));
}

/** Pinyin and meaning under a drill text. It stays empty while loading or after a failure: a hint never blocks the drill. */
export function mountDrillHint(container: HTMLElement, { call, text, locale, signal }: DrillHintOptions): () => void {
  const root = container.ownerDocument.createElement("div");
  root.className = "lh-coach-drill-hint";
  container.append(root);
  let disposed = false;
  void (async () => {
    try {
      const reply = await call("get-drill-hints", { text, locale });
      if (!disposed && !signal.aborted) fill(root, reply);
    } catch {
      // The drill works without its hint.
    }
  })();
  return () => {
    disposed = true;
    root.remove();
  };
}

type DrillReferenceOptions = {
  call: DrillCall;
  text: string;
  locale: CoachLocale;
  isLive: () => boolean;
  onSettingsError: (message: string) => void;
};

/** The Play reference button and its status line, enabled once the saved settings show an Azure key. */
export function mountDrillReference(container: HTMLElement, { call, text, locale, isLive, onSettingsError }: DrillReferenceOptions): () => void {
  const document = container.ownerDocument;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "lh-coach-button";
  button.textContent = "Play reference";
  const status = document.createElement("p");
  status.className = "lh-coach-lesson-drill__status";
  const audio = document.createElement("audio");
  container.append(button, status, audio);
  const player = createReferenceAudioPlayer({ call, button, status, audio, isLive, readInput: () => ({ text, locale }) });
  button.addEventListener("click", () => { void player.play(); });
  void call("get-settings").then(value => {
    if (!isLive() || !isRecord(value)) return;
    player.setAvailable({ configured: value.configured === true, region: typeof value.region === "string" ? value.region : "" });
  }).catch(() => {
    if (isLive()) onSettingsError("The saved settings could not be read.");
  });
  return player.dispose;
}
