import type { PluginQuestionGradingOutcome } from "learnharness-plugin-api";
import { isRecord } from "./json-record.ts";
import type { CoachLocale, WordAssessment } from "./judge-types.ts";
import { mountReadAloudResult } from "./read-aloud-result-view.ts";
import { mountRecordingEditor } from "./recording-editor.ts";

export type PassageSpeakingOptions = {
  call: (operation: string, input?: unknown) => Promise<unknown>;
  locale: CoachLocale;
  /** Headwords from the passage result. */
  plannedWords: string[];
  signal: AbortSignal;
};

function element<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = parent.ownerDocument.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

let pickerMounts = 0;

function failureText(error: unknown): string {
  return error instanceof Error ? error.message : "The recording could not be graded.";
}

/** A record-then-grade block: each fresh clip is sent through `grade`, and only the latest answer is shown. */
function mountGradedRecorder(parent: HTMLElement, grade: (recording: string, into: HTMLElement) => Promise<void>): () => void {
  const editorHost = element(parent, "div", "lh-coach-speaking__recorder");
  const output = element(parent, "div", "lh-coach-speaking__output");
  let latest = 0;
  const editor = mountRecordingEditor(editorHost, {
    active: true,
    onChange(recording) {
      const turn = ++latest;
      output.replaceChildren();
      if (recording === undefined) return;
      // Each clip writes into its own node, so a slow earlier reply lands in a node that is no longer shown.
      const into = element(output, "div", "lh-coach-speaking__turn");
      grade(recording, into).catch(error => {
        if (turn === latest) into.textContent = failureText(error);
      });
    },
  });
  return () => { latest = Infinity; editor.dispose(); editorHost.remove(); output.remove(); };
}

function mountWordStep(parent: HTMLElement, word: string, options: PassageSpeakingOptions): () => void {
  const row = element(parent, "div", "lh-coach-speaking__word");
  row.dataset.word = word;
  element(row, "div", "lh-coach-read-aloud__label", `Say: ${word}`);
  const disposeRecorder = mountGradedRecorder(row, async (recording, into) => {
    const result = await options.call("grade-passage-word", { recording, word, locale: options.locale });
    if (!options.signal.aborted) mountReadAloudResult(into, { result } as PluginQuestionGradingOutcome);
  });
  return () => { disposeRecorder(); row.remove(); };
}

function unitText(word: WordAssessment): string {
  const phonemes = (word.phonemes ?? []).map(sound => `${sound.phoneme} ${Math.round(sound.score)}`);
  const syllables = (word.syllables ?? []).map(syllable => `${syllable.pinyin} ${syllable.score === undefined ? "unscored" : Math.round(syllable.score)}`);
  return [...phonemes, ...syllables].join(" · ");
}

function showSentenceResult(into: HTMLElement, reply: unknown): void {
  if (!isRecord(reply) || reply.status !== "ok") {
    const notice = element(into, "p", "lh-coach-speaking__notice", isRecord(reply) && typeof reply.reason === "string" ? reply.reason : "The sentence could not be assessed.");
    notice.setAttribute("role", "status");
    return;
  }
  const scores = isRecord(reply.scores) ? reply.scores : {};
  element(into, "p", "lh-coach-speaking__recognised", String(reply.recognised ?? ""));
  element(into, "p", "lh-coach-speaking__understood", reply.understood === true ? "Used the word" : "I did not hear the word");
  const word = isRecord(reply.word) ? reply.word as WordAssessment : undefined;
  if (word) element(into, "p", "lh-coach-speaking__units", `${word.word}: ${unitText(word)}`);
  const accuracy = typeof scores.accuracy === "number" ? `Accuracy ${Math.round(scores.accuracy)}` : "";
  const fluency = typeof scores.fluency === "number" ? `Fluency ${Math.round(scores.fluency)}` : "";
  element(into, "p", "lh-coach-speaking__scores", [accuracy, fluency].filter(Boolean).join(" · "));
}

function mountSentenceStep(parent: HTMLElement, options: PassageSpeakingOptions): () => void {
  const section = element(parent, "div", "lh-coach-speaking__sentence");
  element(section, "div", "lh-coach-read-aloud__label", "Now say a sentence with one of the words");
  // One radio per planned word (the first chosen); the chosen word is the target of the next sentence.
  let target = options.plannedWords[0] ?? "";
  const group = `lh-coach-speaking-target-${++pickerMounts}`;
  options.plannedWords.forEach((word, index) => {
    const choice = element(section, "label", "lh-coach-speaking__choice");
    const radio = element(choice, "input", "lh-coach-speaking__picker");
    radio.type = "radio";
    radio.name = group;
    radio.value = word;
    radio.checked = index === 0;
    radio.addEventListener("change", () => { target = word; });
    element(choice, "span", "", word);
  });
  const dispose = mountGradedRecorder(section, async (recording, into) => {
    const reply = await options.call("assess-own-sentence", { recording, targetWord: target, locale: options.locale });
    if (!options.signal.aborted) showSentenceResult(into, reply);
  });
  return () => { dispose(); section.remove(); };
}

/** The speaking step: each planned word said in turn, then one in the learner's own sentence. */
export function mountPassageSpeaking(container: HTMLElement, options: PassageSpeakingOptions): () => void {
  const root = element(container, "div", "lh-coach-speaking");
  const disposers = [
    ...options.plannedWords.map(word => mountWordStep(root, word, options)),
    mountSentenceStep(root, options),
  ];
  return () => { for (const dispose of disposers) dispose(); root.remove(); };
}

/** After the result: a button that opens the speaking step with the passage's own planned words. */
export function mountPassageSpeakingOffer(container: HTMLElement, options: PassageSpeakingOptions): () => void {
  const offer = element(container, "div", "lh-coach-speaking-offer");
  const button = element(offer, "button", "lh-coach-speaking-offer__button", "Practise speaking these words");
  button.type = "button";
  let dispose = () => {};
  button.addEventListener("click", () => {
    button.disabled = true;
    dispose = mountPassageSpeaking(offer, options);
  });
  return () => { dispose(); offer.remove(); };
}
