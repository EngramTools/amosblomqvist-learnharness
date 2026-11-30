import type { PluginFrontendContext, PluginQuestionMountContext } from "learnharness-plugin-api";
import { createReferenceAudioPlayer } from "./reference-audio-player.ts";
import { openReadAloudDrillSurface } from "./drill-surface.ts";
import {
  contrastLabel,
  generateLessonPairs,
  lessonPairCountMessage,
  type LessonPair,
  type PronunciationContrast,
} from "./pronunciation-pairs.ts";
import type { PronunciationLessonPayload } from "./pronunciation-lesson-contract.ts";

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
    play.className = "lh-coach-lesson__play";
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
    drill.className = "lh-coach-lesson__drill";
    drill.addEventListener("click", () => {
      openReadAloudDrillSurface({ ui, signal, call, text: word.text, locale });
    });
    play.addEventListener("click", () => { void player.play(); });
    signal.addEventListener("abort", () => player.dispose(), { once: true });
    void call("get-settings").then(value => {
      if (!isLive() || !value || typeof value !== "object") return;
      const record = value as Record<string, unknown>;
      player.setAvailable({
        configured: record.configured === true,
        region: typeof record.region === "string" ? record.region : "",
      });
    }).catch(() => {});
    side.append(text, hint, play, playStatus, audio, drill);
    return side;
  };

  row.append(mountSide(pair.a, "lh-coach-lesson__side"), mountSide(pair.b, "lh-coach-lesson__side"));
  return row;
}

export function mountPronunciationLessonQuestion(container: HTMLElement, ctx: LessonContext): () => void {
  const { input, signal, call, ui } = ctx;
  if (signal.aborted) return () => {};
  const document = container.ownerDocument;
  const generated = generateLessonPairs(input.payload.language, input.payload.contrast as PronunciationContrast);
  const root = document.createElement("div");
  root.className = "lh-coach-lesson";
  container.append(root);

  const prompt = document.createElement("div");
  prompt.className = "lh-coach-lesson__prompt";
  root.append(prompt);

  const target = document.createElement("div");
  target.className = "lh-coach-lesson__target";
  const label = document.createElement("div");
  label.className = "lh-coach-read-aloud__label";
  label.textContent = "Target contrast";
  const contrast = document.createElement("p");
  contrast.className = "lh-coach-lesson__contrast";
  contrast.textContent = contrastLabel(input.payload.language, input.payload.contrast as PronunciationContrast);
  target.append(label, contrast);
  root.append(target);

  const shortfall = lessonPairCountMessage(generated);
  if (shortfall) {
    const notice = document.createElement("p");
    notice.className = "lh-coach-lesson__notice";
    notice.textContent = shortfall;
    root.append(notice);
  }

  const pairsHeading = document.createElement("div");
  pairsHeading.className = "lh-coach-read-aloud__label";
  pairsHeading.textContent = "Practice pairs";
  root.append(pairsHeading);
  const list = document.createElement("ul");
  list.className = "lh-coach-lesson__pairs";
  for (const pair of generated.pairs) list.append(pairRow(document, pair, input.payload.language, call, ui, signal));
  root.append(list);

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
  try {
    markdown = ui.mountMarkdown(prompt, { text: input.question }, { signal });
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}