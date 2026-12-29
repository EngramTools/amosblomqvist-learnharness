import type { PluginFrontendContext, PluginQuestionMountContext } from "learnharness-plugin-api";
import { createReferenceAudioPlayer } from "./reference-audio-player.ts";
import { openReadAloudDrillSurface } from "./drill-surface.ts";
import {
  contrastLabel,
  lessonPairCountMessage,
  type GeneratedLessonPairs,
  type LessonPair,
  type PronunciationContrast,
} from "./pronunciation-contrasts.ts";
import { LESSON_PAIRS_OPERATION, type PronunciationLessonPayload } from "./pronunciation-lesson-contract.ts";

type ReferenceAudioPlayer = ReturnType<typeof createReferenceAudioPlayer>;

type LessonContext = PluginQuestionMountContext<PronunciationLessonPayload> & {
  call: PluginFrontendContext["call"];
  ui: Pick<PluginFrontendContext["ui"], "mountMarkdown" | "openSurface">;
};

function pairRow(
  document: Document,
  pair: LessonPair,
  locale: PronunciationLessonPayload["language"],
  call: LessonContext["call"],
  ui: LessonContext["ui"],
  signal: AbortSignal,
  players: ReferenceAudioPlayer[],
): HTMLElement {
  const row = document.createElement("li");
  row.className = "lh-coach-lesson__pair";

  const mountSide = (word: LessonPair["a"], className: string) => {
    const side = document.createElement("div");
    side.className = className;
    const text = document.createElement("span");
    text.className = "lh-coach-lesson__word";
    text.lang = locale;
    text.textContent = word.text;
    const hint = document.createElement("span");
    hint.className = "lh-coach-lesson__hint";
    hint.textContent = word.hint;
    const play = document.createElement("button");
    play.type = "button";
    play.textContent = "Play";
    play.className = "lh-coach-lesson__play lh-coach-button";
    const playStatus = document.createElement("p");
    playStatus.className = "lh-coach-lesson__play-status";
    const audio = document.createElement("audio");
    const isLive = () => !signal.aborted;
    const player = createReferenceAudioPlayer({
      call,
      button: play,
      status: playStatus,
      audio,
      isLive,
      readInput: () => ({ text: word.text, locale }),
    });
    const drill = document.createElement("button");
    drill.type = "button";
    drill.textContent = "Drill this";
    drill.className = "lh-coach-lesson__drill lh-coach-button";
    drill.addEventListener("click", () => {
      openReadAloudDrillSurface({ ui, signal, call, text: word.text, locale });
    });
    play.addEventListener("click", () => { void player.play(); });
    signal.addEventListener("abort", () => player.dispose(), { once: true });
    players.push(player);
    side.append(text, hint, play, playStatus, audio, drill);
    return side;
  };

  row.append(mountSide(pair.a, "lh-coach-lesson__side"), mountSide(pair.b, "lh-coach-lesson__side"));
  return row;
}

function textElement(document: Document, className: string, text: string, tag = "p"): HTMLElement {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function readSettings(value: unknown): { configured: boolean; region: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { configured, region } = value as Record<string, unknown>;
  return { configured: configured === true, region: typeof region === "string" ? region : "" };
}

function mountPairs(root: HTMLElement, generated: GeneratedLessonPairs, ctx: LessonContext): void {
  const { input, signal, call, ui } = ctx;
  const document = root.ownerDocument;
  const shortfall = lessonPairCountMessage(generated);
  if (shortfall) root.append(textElement(document, "lh-coach-lesson__notice", shortfall));
  root.append(textElement(document, "lh-coach-read-aloud__label", "Practice pairs", "div"));
  const list = document.createElement("ul");
  list.className = "lh-coach-lesson__pairs";
  const players: ReferenceAudioPlayer[] = [];
  for (const pair of generated.pairs) list.append(pairRow(document, pair, input.payload.language, call, ui, signal, players));
  root.append(list);
  void call("get-settings").then(value => {
    const settings = readSettings(value);
    if (signal.aborted || !settings) return;
    for (const player of players) player.setAvailable(settings);
  }).catch(() => {});
}

function mountTarget(root: HTMLElement, ctx: LessonContext): void {
  const document = root.ownerDocument;
  const { language, contrast } = ctx.input.payload;
  const target = document.createElement("div");
  target.className = "lh-coach-lesson__target";
  target.append(
    textElement(document, "lh-coach-read-aloud__label", "Target contrast", "div"),
    textElement(document, "lh-coach-lesson__contrast", contrastLabel(language, contrast as PronunciationContrast)),
  );
  root.append(target);
}

/** The pairs are built by the backend, so the browser bundle carries no dictionaries. */
function loadPairs(root: HTMLElement, ctx: LessonContext): void {
  const { language, contrast } = ctx.input.payload;
  const failed = () => {
    if (!ctx.signal.aborted) root.append(textElement(root.ownerDocument, "lh-coach-lesson__notice", "The practice pairs could not be loaded."));
  };
  void ctx.call(LESSON_PAIRS_OPERATION, { language, contrast }).then(
    value => { if (!ctx.signal.aborted) mountPairs(root, value as GeneratedLessonPairs, ctx); },
    failed,
  );
}

/** The lesson card: the target contrast and its practice pairs; `prompt: false` is the answered transcript card. */
export function mountPronunciationLessonQuestion(
  container: HTMLElement,
  ctx: LessonContext,
  options: { prompt: boolean } = { prompt: true },
): () => void {
  const { signal, ui } = ctx;
  if (signal.aborted) return () => {};
  const root = container.ownerDocument.createElement("div");
  root.className = "lh-coach-lesson";
  container.append(root);

  const prompt = root.ownerDocument.createElement("div");
  prompt.className = "lh-coach-lesson__prompt";
  if (options.prompt) root.append(prompt);
  mountTarget(root, ctx);
  loadPairs(root, ctx);

  let markdown: ReturnType<LessonContext["ui"]["mountMarkdown"]> | undefined;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener("abort", dispose);
    try { markdown?.dispose(); } catch {}
    root.remove();
  };
  signal.addEventListener("abort", dispose, { once: true });
  if (!options.prompt) return dispose;
  try {
    markdown = ui.mountMarkdown(prompt, { text: ctx.input.question }, { signal });
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}
