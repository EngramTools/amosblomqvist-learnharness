import type { PluginQuestionAnswerState } from "learnharness-plugin-api";
import { isRecord } from "./json-record.ts";
import type { CoachLocale } from "./judge-types.ts";
import type { PassageQuestion, PassageResult } from "./passage-contract.ts";
import { mountPassageReader } from "./passage-reader-view.ts";

export type PassageTextOptions = {
  call: (operation: string, input?: unknown) => Promise<unknown>;
  language: CoachLocale;
  text: string;
  plannedWords: string[];
  /** Planned words get their highlight class and `data-planned` only once the questions are answered. */
  highlightPlanned: boolean;
  signal: AbortSignal;
};

/** The passage card body: a label and the passage text the learner reads before answering, rendered through the reader. */
export function mountPassageText(container: HTMLElement, options: PassageTextOptions): () => void {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-passage";
  const label = document.createElement("div");
  label.className = "lh-coach-read-aloud__label";
  label.textContent = "Read this passage";
  const body = document.createElement("p");
  body.className = "lh-coach-passage__text";
  body.lang = options.language;
  root.append(label, body);
  container.append(root);
  const disposeReader = mountPassageReader(body, {
    call: options.call,
    locale: options.language,
    text: options.text,
    plannedWords: options.plannedWords,
    highlightPlanned: options.highlightPlanned,
    signal: options.signal,
  });
  return () => {
    disposeReader();
    root.remove();
  };
}

/** `choices`: undefined leaves the selection as it is, null clears it, an array selects each question's option. */
export type PassageQuestionsState = { choices?: readonly unknown[] | null; active: boolean };

export type PassageQuestionsHandle = { update(next: PassageQuestionsState): void; dispose(): void };

/** The choices a controlled answer carries: a ready `{ choices: [...] }`, or an unready partial one (`null` = unanswered). */
export function passageChoicesOf(answer: PluginQuestionAnswerState): readonly unknown[] | undefined {
  return answer.status !== "empty" && isRecord(answer.value) && Array.isArray(answer.value.choices) ? answer.value.choices : undefined;
}

let questionsMounts = 0;

/** The three comprehension questions, one radio group each. Every change publishes a fresh copy of the choices, `null`
 *  for a question not answered yet, so the host's draft always matches the radios; the initial state (a restored
 *  answer, an inactive card) is shown as given. */
export function mountPassageQuestions(
  container: HTMLElement,
  questions: PassageQuestion[],
  onChange: (choices: Array<number | null>) => void,
  initial: PassageQuestionsState = { active: true },
): PassageQuestionsHandle {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-passage-questions";
  // Radios with one name form one group across the whole document, so each mount gets its own names: two passage
  // cards on one page must never clear each other's choices.
  const groupPrefix = `lh-coach-passage-${++questionsMounts}`;
  const choices: Array<number | null> = questions.map(() => null);
  const radios: HTMLInputElement[][] = questions.map((question, questionIndex) => {
    const item = document.createElement("fieldset");
    item.className = "lh-coach-passage-questions__item";
    const legend = document.createElement("legend");
    legend.className = "lh-coach-passage-questions__prompt";
    legend.textContent = question.question;
    item.append(legend);
    const group = question.options.map((option, optionIndex) => {
      const row = document.createElement("label");
      row.className = "lh-coach-passage-questions__option";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = `${groupPrefix}-${questionIndex}`;
      radio.addEventListener("change", () => {
        choices[questionIndex] = optionIndex;
        onChange([...choices]);
      });
      const text = document.createElement("span");
      text.textContent = option;
      row.append(radio, text);
      item.append(row);
      return radio;
    });
    root.append(item);
    return group;
  });
  const update = (next: PassageQuestionsState) => {
    radios.forEach((group, questionIndex) => {
      if (next.choices !== undefined) {
        const choice = next.choices?.[questionIndex];
        choices[questionIndex] = typeof choice === "number" && Number.isInteger(choice) && choice >= 0 && choice < group.length ? choice : null;
      }
      group.forEach((radio, optionIndex) => {
        radio.checked = choices[questionIndex] === optionIndex;
        radio.disabled = !next.active;
      });
    });
  };
  update(initial);
  container.append(root);
  return { update, dispose: () => root.remove() };
}

/** The answered card: the score and the planned words, or the unavailable reason. */
export function mountPassageResult(container: HTMLElement, result: PassageResult): () => void {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-passage-result";
  if (result.status === "unavailable") {
    const notice = document.createElement("p");
    notice.className = "lh-coach-passage-result__notice";
    notice.setAttribute("role", "status");
    notice.textContent = result.reason;
    root.append(notice);
  } else {
    const score = document.createElement("p");
    score.className = "lh-coach-passage-result__score";
    score.textContent = `Score: ${result.correct.filter(Boolean).length} of 3`;
    const words = document.createElement("p");
    words.className = "lh-coach-passage-result__words";
    words.textContent = `New words: ${result.plannedWords.join(", ")}`;
    root.append(score, words);
  }
  container.append(root);
  return () => root.remove();
}

export type PassagePlayOptions = {
  call: (operation: string, input?: unknown) => Promise<unknown>;
  language: CoachLocale;
  text: string;
  /** Test seam; the browser plays a data URL through an audio element. */
  playAudio?: (source: string) => Promise<void>;
};

const UNREADABLE_AUDIO = "The passage audio could not be read.";

function audioSource(reply: unknown): { source?: string; reason?: string } {
  if (!isRecord(reply)) return { reason: UNREADABLE_AUDIO };
  if (reply.status === "unavailable" && typeof reply.reason === "string") return { reason: reply.reason };
  if (reply.status !== "ok") return { reason: UNREADABLE_AUDIO };
  const { audioBase64, contentType } = reply;
  if (typeof audioBase64 !== "string" || typeof contentType !== "string") return { reason: UNREADABLE_AUDIO };
  return { source: `data:${contentType};base64,${audioBase64}` };
}

type PlayControls = {
  button: HTMLButtonElement;
  status: HTMLElement;
  isLive: () => boolean;
  play: (source: string) => Promise<void>;
};

/** One press: request the passage audio, show any unavailable reason, then play it. */
async function playPassage(controls: PlayControls, options: PassagePlayOptions): Promise<void> {
  const { button, status, isLive } = controls;
  button.disabled = true;
  status.textContent = "Loading passage audio…";
  try {
    const { source, reason } = audioSource(await options.call("get-passage-audio", { language: options.language, text: options.text }));
    if (!isLive()) return;
    status.textContent = reason ?? "";
    if (source) await controls.play(source);
  } catch (error) {
    if (isLive()) status.textContent = error instanceof Error ? error.message : "The passage audio could not be played.";
  } finally {
    if (isLive()) button.disabled = false;
  }
}

function elementPlayer(audio: HTMLAudioElement): (source: string) => Promise<void> {
  return async source => {
    audio.src = source;
    if (typeof audio.play === "function") await audio.play();
  };
}

/** A Play button that requests the passage audio only when pressed; an unavailable reason shows beside it. */
export function mountPassagePlay(container: HTMLElement, options: PassagePlayOptions): () => void {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-passage-play";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "lh-coach-button";
  button.textContent = "Play passage";
  const status = document.createElement("span");
  status.className = "lh-coach-passage-play__status";
  status.setAttribute("role", "status");
  let live = true;
  const audio = document.createElement("audio");
  const controls: PlayControls = { button, status, isLive: () => live, play: options.playAudio ?? elementPlayer(audio) };
  button.addEventListener("click", () => {
    if (!button.disabled) void playPassage(controls, options);
  });
  root.append(button, status);
  container.append(root);
  return () => {
    live = false;
    if (typeof audio.pause === "function") audio.pause();
    root.remove();
  };
}
