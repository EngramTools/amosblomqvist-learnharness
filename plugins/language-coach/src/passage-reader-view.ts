import type { CoachLocale } from "./judge-types.ts";
import { isRecord } from "./json-record.ts";
import { mountWordCard } from "./word-card-view.ts";

/** One token from `tokenize-passage`; only the fields the reader renders. */
type PassageReaderToken = {
  text: string;
  wordLike: boolean;
  pinyin?: string;
  planned: boolean;
};

export type PassageReaderOptions = {
  call: (operation: string, input?: unknown) => Promise<unknown>;
  locale: CoachLocale;
  text: string;
  plannedWords: string[];
  highlightPlanned: boolean;
  signal: AbortSignal;
};

/** The pinyin switch: a labelled checkbox whose change runs `onToggle`; zh-CN readers only. */
function pinyinToggle(document: Document, onToggle: (show: boolean) => void): { element: HTMLElement; input: HTMLInputElement } {
  const label = document.createElement("label");
  label.className = "lh-coach-passage-reader__toggle";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = true;
  input.className = "lh-coach-passage-reader__toggle-input";
  const caption = document.createElement("span");
  caption.className = "lh-coach-passage-reader__toggle-label";
  caption.textContent = "Show pinyin";
  input.addEventListener("change", () => onToggle(input.checked));
  label.append(input, caption);
  return { element: label, input };
}

/** How the reader renders word tokens: the zh-CN pinyin row, the planned highlight, and the tap handler. */
type TokenRender = {
  document: Document;
  zh: boolean;
  highlightPlanned: boolean;
  onTap: (button: HTMLButtonElement, token: PassageReaderToken) => void;
};

/** One tappable word: pinyin above the characters in zh-CN, a highlight class and `data-planned` for planned words. */
function wordButton(token: PassageReaderToken, render: TokenRender): HTMLButtonElement {
  const { document } = render;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "lh-coach-passage-reader__word";
  if (render.zh && token.pinyin !== undefined) {
    const pinyin = document.createElement("span");
    pinyin.className = "lh-coach-passage-reader__pinyin";
    pinyin.textContent = token.pinyin;
    button.append(pinyin);
  }
  const characters = document.createElement("span");
  characters.className = "lh-coach-passage-reader__characters";
  characters.textContent = token.text;
  button.append(characters);
  if (token.planned && render.highlightPlanned) {
    button.classList.add("lh-coach-passage-reader__word--planned");
    button.setAttribute("data-planned", "true");
  }
  button.addEventListener("click", () => render.onTap(button, token));
  return button;
}

/** The passage text as tokens: word-like tokens become buttons, punctuation and spaces plain text. */
function renderTokens(body: HTMLElement, tokens: PassageReaderToken[], render: TokenRender): void {
  const fragment = render.document.createDocumentFragment();
  for (const token of tokens) fragment.append(token.wordLike ? wordButton(token, render) : token.text);
  body.replaceChildren(fragment);
}

type OpenCard = { button: HTMLButtonElement; card: HTMLElement; abort: AbortController };

/** Opens the dictionary card for one tapped word (one card at a time) and banks list words; a failed bank write never blocks the card. */
function wordCardOpener(call: PassageReaderOptions["call"], locale: CoachLocale): { tap(button: HTMLButtonElement, token: PassageReaderToken): void; close(): void } {
  let open: OpenCard | undefined;
  const close = () => {
    if (!open) return;
    open.abort.abort();
    open.button.setAttribute("aria-expanded", "false");
    open.card.remove();
    open = undefined;
  };
  const tap = (button: HTMLButtonElement, token: PassageReaderToken) => {
    if (open?.button === button) {
      close();
      return;
    }
    close();
    const card = button.ownerDocument.createElement("div");
    card.className = "lh-coach-passage-reader__word-card";
    card.id = `lh-coach-passage-word-card-${crypto.randomUUID()}`;
    button.setAttribute("aria-expanded", "true");
    button.setAttribute("aria-controls", card.id);
    button.after(card);
    const abort = new AbortController();
    open = { button, card, abort };
    mountWordCard(card, { call, word: token.text, locale, signal: abort.signal });
    void call("record-tapped-word", { language: locale, word: token.text }).catch(() => {});
  };
  return { tap, close };
}

/** A token's optional pinyin is absent or a string; its flags are booleans. */
function hasTokenFields(token: Record<string, unknown>): boolean {
  return typeof token.wordLike === "boolean" && typeof token.planned === "boolean"
    && (token.pinyin === undefined || typeof token.pinyin === "string");
}

function isReaderToken(token: unknown): token is PassageReaderToken {
  return isRecord(token) && typeof token.text === "string" && hasTokenFields(token);
}

/** The tokens from a `tokenize-passage` reply, or an empty list when the reply is not readable. */
function tokensOf(reply: unknown): PassageReaderToken[] {
  if (!isRecord(reply) || !Array.isArray(reply.tokens)) return [];
  return reply.tokens.every(isReaderToken) ? reply.tokens : [];
}

function setPinyinVisible(body: HTMLElement, visible: boolean): void {
  for (const row of body.querySelectorAll(".lh-coach-passage-reader__pinyin")) (row as HTMLElement).hidden = !visible;
}

/** The pinyin preference behind the switch: `ready` settles once the saved choice is applied; `shown` is the switch's state. */
type PinyinPreference = { ready: Promise<void>; shown: () => boolean };

/** Locales without pinyin: no switch, nothing to wait for. */
const NO_PINYIN_SWITCH: PinyinPreference = { ready: Promise.resolve(), shown: () => true };

/** The zh-CN pinyin switch: it starts from the saved choice (shown by default), saves every change, and reverts a
 *  change the backend refused unless a newer change superseded it. */
function pinyinPreference(root: HTMLElement, body: HTMLElement, options: Pick<PassageReaderOptions, "call" | "signal">): PinyinPreference {
  const { call, signal } = options;
  let version = 0;
  let saved = true;
  const toggle = pinyinToggle(root.ownerDocument, show => {
    const current = ++version;
    setPinyinVisible(body, show);
    void call("set-reader-preferences", { showPinyin: show }).then(() => {
      if (current === version) saved = show;
    }, () => {
      if (!signal.aborted && current === version) apply(saved);
    });
  });
  const apply = (show: boolean) => {
    toggle.input.checked = show;
    setPinyinVisible(body, show);
  };
  root.prepend(toggle.element);
  const ready = call("get-reader-preferences").then(reply => {
    if (signal.aborted) return;
    saved = !isRecord(reply) || reply.showPinyin !== false;
    if (version === 0) apply(saved);
  }, () => {
    // No preference reply: the default (shown) stands.
  });
  return { ready, shown: () => toggle.input.checked };
}

/** The reader view: every word is a button opening its dictionary card; zh-CN adds a pinyin row above the
 *  characters with a switch that remembers its state. The plain text renders first, so a failed tokenisation
 *  or an unavailable backend still leaves the passage readable. */
export function mountPassageReader(container: HTMLElement, options: PassageReaderOptions): () => void {
  const { call, locale, text, plannedWords, signal } = options;
  const document = container.ownerDocument;
  const zh = locale === "zh-CN";
  const root = document.createElement("div");
  root.className = "lh-coach-passage-reader";
  container.append(root);

  const body = document.createElement("div");
  body.className = "lh-coach-passage-reader__text";
  body.lang = locale;
  body.textContent = text;
  root.append(body);

  const preference = zh ? pinyinPreference(root, body, options) : NO_PINYIN_SWITCH;
  const cards = wordCardOpener(call, locale);
  const render: TokenRender = { document, zh, highlightPlanned: options.highlightPlanned, onTap: cards.tap };

  void Promise.all([
    call("tokenize-passage", { language: locale, text, plannedWords }),
    preference.ready,
  ]).then(([reply]) => {
    if (signal.aborted) return;
    const tokens = tokensOf(reply);
    if (tokens.length === 0 && text !== "") return;
    renderTokens(body, tokens, render);
    setPinyinVisible(body, preference.shown());
  }, () => {
    // The plain text already shows the passage.
  });

  return () => {
    cards.close();
    root.remove();
  };
}
