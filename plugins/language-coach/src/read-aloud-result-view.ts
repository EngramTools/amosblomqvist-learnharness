import type { PluginQuestionGradingOutcome } from "learnharness-plugin-api";
import type { PhonemeScore, ReadAloudResult, WordScore } from "./read-aloud-contract.ts";
import { mountResultPitch } from "./read-aloud-pitch-view.ts";
import type { CoachLocale } from "./judge-types.ts";
import { mountWordCard, type WordCardOptions } from "./word-card-view.ts";
import { isSubstitution } from "./heard-sounds.ts";
import type { SyllableScore } from "./read-aloud-contract.ts";

/** Tapping a word row opens its dictionary card; without this the rows are plain items. */
export type WordCardAccess = Pick<WordCardOptions, "call" | "playAudio"> & { locale: CoachLocale };

/** The answered card: one row per word, with per-sound (en-US) or per-syllable (zh-CN) detail. */

function section(document: Document, className: string, heading: string): HTMLElement {
  const element = document.createElement("section");
  element.className = `lh-coach-read-aloud__section ${className}`;
  const label = document.createElement("div");
  label.className = "lh-coach-read-aloud__label";
  label.textContent = heading;
  element.append(label);
  return element;
}

function paragraph(document: Document, className: string, text: string): HTMLElement {
  const element = document.createElement("p");
  element.className = className;
  element.textContent = text;
  return element;
}

function mountUnavailable(document: Document, container: HTMLElement, reason: string): void {
  const unavailable = section(document, "lh-coach-read-aloud__unavailable", "Pronunciation unavailable");
  unavailable.setAttribute("role", "status");
  unavailable.append(paragraph(document, "lh-coach-read-aloud__prose", "Your recording was saved. The pronunciation assessment could not finish, so there is no score."));
  unavailable.append(paragraph(document, "lh-coach-read-aloud__prose", reason));
  container.append(unavailable);
}

/** One detail chip per sound: IPA with what was heard. */
function soundLabel(phoneme: PhonemeScore, wrong: boolean): string {
  const scored = `${phoneme.phoneme} ${Math.round(phoneme.score)}`;
  if (phoneme.heard === undefined || phoneme.heard === phoneme.phoneme) return scored;
  return `${scored} (heard ${phoneme.heard})${wrong ? " wrong sound" : ""}`;
}

/** Pinyin with its score, naming the parts the judge said to correct. */
function syllableLabel(syllable: SyllableScore): string {
  if (syllable.score === undefined) return `${syllable.pinyin} unscored`;
  const scored = `${syllable.pinyin} ${Math.round(syllable.score)}`;
  return syllable.wrong ? `${scored} (wrong ${syllable.wrong.join(", ")})` : scored;
}

/** The sound-by-sound line; `low` marks a weak score or a sound heard as another. */
function soundsLine(document: Document, text: string, low?: boolean): HTMLElement {
  const detail = document.createElement("span");
  detail.className = "lh-coach-read-aloud__sounds";
  if (low !== undefined) detail.dataset.low = String(low);
  detail.textContent = text;
  return detail;
}

/** A missing score is shown as unavailable, never as a zero. */
function wordScoreText(word: WordScore): string {
  if (word.omitted) return "omitted";
  if (word.noDictionaryPronunciation) return "no dictionary pronunciation";
  return word.score === undefined ? "score unavailable" : `${Math.round(word.score)}`;
}

function mountWord(document: Document, list: HTMLElement, word: WordScore, tap?: (row: HTMLElement, word: string) => void): void {
  const item = document.createElement("li");
  item.className = "lh-coach-read-aloud__word";
  item.dataset.word = word.word;
  if (word.score !== undefined) item.dataset.score = String(Math.round(word.score));
  const name = document.createElement("span");
  name.className = "lh-coach-read-aloud__word-name";
  name.textContent = word.word;
  const score = document.createElement("span");
  score.className = "lh-coach-read-aloud__word-score";
  score.textContent = wordScoreText(word);
  item.append(name, score);
  const phonemes = word.phonemes ?? [];
  if (phonemes.length > 0) {
    const expected = phonemes.map(sound => sound.phoneme);
    const wrong = phonemes.map((sound, index) => isSubstitution(sound.phoneme, sound.heard, expected.slice(index + 1), expected[index - 1]));
    const labels = phonemes.map((sound, index) => soundLabel(sound, wrong[index]!));
    item.append(soundsLine(document, labels.join(" · "), wrong.includes(true) || phonemes.some(sound => sound.score < 60)));
  }
  const syllables = word.syllables ?? [];
  if (syllables.length > 0) {
    item.append(soundsLine(document, syllables.map(syllableLabel).join(" · "), syllables.some(syllable => syllable.wrong !== undefined)));
  } else if (word.noSyllableDetail) {
    item.append(soundsLine(document, "no syllable detail"));
  }
  if (tap) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "lh-coach-read-aloud__word-button";
    button.dataset.word = word.word;
    button.setAttribute("aria-expanded", "false");
    button.append(...item.childNodes);
    button.addEventListener("click", () => tap(item, word.word));
    item.append(button);
  }
  list.append(item);
}

/** One card at a time: tapping the open row again, or another row, collapses it; `close` aborts the open card. */
function wordCardOpener(access: WordCardAccess): { tap: (row: HTMLElement, word: string) => void; close: () => void } {
  const expanded = (row: HTMLElement, value: "true" | "false") => {
    const button = row.querySelector("button");
    if (button) button.setAttribute("aria-expanded", value);
  };
  let open: { row: HTMLElement; card: HTMLElement; abort: AbortController } | undefined;
  const close = () => {
    if (!open) return;
    open.abort.abort();
    expanded(open.row, "false");
    open.card.remove();
    open = undefined;
  };
  const tap = (row: HTMLElement, word: string) => {
    const same = open?.row === row;
    close();
    if (same) return;
    const card = row.ownerDocument.createElement("div");
    card.className = "lh-coach-read-aloud__word-card";
    card.id = `lh-coach-word-card-${crypto.randomUUID()}`;
    const button = row.querySelector("button");
    if (button) button.setAttribute("aria-controls", card.id);
    expanded(row, "true");
    row.append(card);
    const abort = new AbortController();
    open = { row, card, abort };
    mountWordCard(card, { ...access, word, signal: abort.signal });
  };
  return { tap, close };
}

/** Render a saved read-aloud result into `container`; the returned function aborts any open word card. */
export function mountReadAloudResult(container: HTMLElement, grading: PluginQuestionGradingOutcome, cards?: WordCardAccess): () => void {
  const document = container.ownerDocument;
  const root = document.createElement("div");
  root.className = "lh-coach-read-aloud";
  container.append(root);
  if ("error" in grading) {
    mountUnavailable(document, root, grading.error);
    return () => {};
  }
  const result: ReadAloudResult = grading.result as ReadAloudResult;
  if (result.status !== "ok") {
    mountUnavailable(document, root, result.reason);
    return () => {};
  }
  const words = section(document, "lh-coach-read-aloud__words", "Each word");
  const list = document.createElement("ul");
  list.className = "lh-coach-read-aloud__word-list";
  const opener = cards && wordCardOpener(cards);
  for (const word of result.words) mountWord(document, list, word, opener?.tap);
  words.append(list);
  root.append(words);
  if (result.pitch) root.append(mountResultPitch(document, result.pitch, cards?.call));
  return opener?.close ?? (() => {});
}
