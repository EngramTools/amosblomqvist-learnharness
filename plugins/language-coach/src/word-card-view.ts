import type { CoachLocale } from "./judge-types.ts";
import { readReferenceAudio } from "./reference-audio-player.ts";

export type WordCardOptions = {
  call: (operation: string, input?: unknown) => Promise<unknown>;
  word: string;
  locale: CoachLocale;
  signal: AbortSignal;
  /** Test seam; the browser plays the data URL through an audio element. */
  playAudio?: (source: string) => Promise<void>;
};

const MAX_GLOSSES = 3;

function line(document: Document, className: string, text: string): HTMLElement {
  const element = document.createElement("p");
  element.className = `lh-coach-word-card__${className}`;
  element.textContent = text;
  return element;
}

function playInBrowser(document: Document, source: string): Promise<void> {
  const audio = new (document.defaultView as unknown as { Audio: new (src: string) => HTMLAudioElement }).Audio(source);
  return audio.play();
}

function playButton(document: Document): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "lh-coach-word-card__play lh-coach-button";
  button.textContent = "Play";
  return button;
}

function mountPlay(card: HTMLElement, status: HTMLElement, { call, word, locale, signal, playAudio }: WordCardOptions): void {
  const document = card.ownerDocument;
  const button = playButton(document);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const reply = readReferenceAudio(await call("get-reference-audio", { text: word, locale }));
      if (signal.aborted) return;
      if (reply.status === "unavailable") {
        status.textContent = reply.reason;
        return;
      }
      status.textContent = "";
      await (playAudio ?? (source => playInBrowser(document, source)))(`data:${reply.contentType};base64,${reply.audioBase64}`);
      button.disabled = false;
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = error instanceof Error ? error.message : "The reference audio could not be played.";
      button.disabled = false;
    }
  });
  card.append(button);
}

function renderFound(card: HTMLElement, reply: Record<string, unknown>, options: WordCardOptions): void {
  const document = card.ownerDocument;
  const glosses = (Array.isArray(reply.glosses) ? reply.glosses : []).slice(0, MAX_GLOSSES);
  const emptyGloss = options.locale === "en-US" ? "no Chinese gloss" : "no English gloss";
  card.append(
    line(document, "headword", typeof reply.form === "string" && reply.form !== reply.headword
      ? `${reply.form} → ${String(reply.headword)}` : String(reply.headword)),
    line(document, "level", String(reply.level)),
    line(document, "pronunciation", String(reply.pronunciation)),
    line(document, "glosses", glosses.length > 0 ? glosses.join("; ") : emptyGloss),
  );
  const status = line(document, "status", "");
  status.setAttribute("role", "status");
  mountPlay(card, status, options);
  card.append(status);
}

/** A tap card for one word: dictionary pinyin, level, glosses and a reference-audio Play button. */
export function mountWordCard(container: HTMLElement, options: WordCardOptions): void {
  const document = container.ownerDocument;
  const card = document.createElement("div");
  card.className = "lh-coach-word-card";
  container.append(card);
  options.call("lookup-word", { locale: options.locale, word: options.word }).then(reply => {
    if (options.signal.aborted) return;
    const result = (reply ?? {}) as Record<string, unknown>;
    if (result.status === "found") renderFound(card, result, options);
    else if (result.status === "unavailable") {
      const play = playButton(document);
      play.disabled = true;
      card.append(line(document, "status", String(result.reason)), play);
    } else card.append(line(document, "status", "no dictionary entry"));
  }, error => {
    if (!options.signal.aborted) card.append(line(document, "status", error instanceof Error ? error.message : "no dictionary entry"));
  });
}
