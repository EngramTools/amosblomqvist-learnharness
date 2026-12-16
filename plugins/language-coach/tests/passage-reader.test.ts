import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { parseHTML } from "linkedom";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { activate } from "../src/backend.ts";
import { isRecord } from "../src/json-record.ts";
import { mountPassageReader } from "../src/passage-reader-view.ts";
import { PASSAGE_EN_VOCAB, PASSAGE_ZH_GLOSSES, PASSAGE_ZH_VOCAB } from "./fixtures/passage-vocab.ts";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });

/** Polls until the condition holds, so a busy host only slows the test down; fails after a bounded wait. */
async function waitFor(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function tempFolder(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporary.push(directory);
  return directory;
}

type FixturePaths = { directory: string; dataDirectory: string };

/** The reader's extra list words. 一会儿 carries the real HSK list's pinyin, which differs from pinyin-pro's
 *  "yí huì er"; the real segmenter splits 不|客气, so only the greedy merge makes 不客气 one token. */
const READER_ZH_VOCAB: Array<[string, string, number]> = [...PASSAGE_ZH_VOCAB, ["一会儿", "yíhuìr", 2], ["不客气", "bú kè qi", 1]];

/** The committed fixture vocabulary written into the production loader's layout: <root>/plugin/vocab and <root>/data. */
function fixturePaths(): FixturePaths {
  const root = tempFolder("passage-reader-");
  const directory = path.join(root, "plugin");
  const vocab = path.join(directory, "vocab");
  fs.mkdirSync(vocab, { recursive: true });
  fs.writeFileSync(path.join(vocab, "en-US.json"), JSON.stringify(PASSAGE_EN_VOCAB));
  fs.writeFileSync(path.join(vocab, "zh-CN.json"), JSON.stringify(READER_ZH_VOCAB));
  fs.writeFileSync(path.join(vocab, "zh-CN-glosses.json"), JSON.stringify(PASSAGE_ZH_GLOSSES));
  const dataDirectory = path.join(root, "data");
  fs.mkdirSync(dataDirectory, { recursive: true });
  return { directory, dataDirectory };
}

function writeLearner(dataDirectory: string, locales: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dataDirectory, "learner.json"), `${JSON.stringify({ version: 1, locales })}\n`);
}

/** The raw learner.json content, read like graded-passage.test.ts reads it. */
function readLearner(dataDirectory: string) {
  return JSON.parse(fs.readFileSync(path.join(dataDirectory, "learner.json"), "utf8"));
}

type Backend = {
  call: (name: string, input?: unknown) => Promise<unknown>;
  dataDirectory: string;
  cleanup: () => void;
};

/** A backend activated exactly as backend.test.ts does, over the committed fixture vocabulary. */
function backend(paths: FixturePaths = fixturePaths()): Backend {
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  const ctx = {
    directory: paths.directory,
    dataDirectory: paths.dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType() {
      return () => {};
    },
    registerProblemType() {
      return () => {};
    },
    registerInstructions() {
      return () => {};
    },
    registerTools() {
      return () => {};
    },
  } as unknown as PluginBackendContext;
  const cleanup = activate(ctx);
  const call = async (name: string, input?: unknown) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Missing handler ${name}`);
    return handler(input);
  };
  return { call, dataDirectory: paths.dataDirectory, cleanup };
}

const ZH_SENTENCE = "我周末吃饺子。";
const ZH_TOKENS = [
  { text: "我", wordLike: true, pinyin: "wǒ", planned: false },
  { text: "周末", wordLike: true, pinyin: "zhōu mò", headword: "周末", planned: true },
  { text: "吃", wordLike: true, pinyin: "chī", planned: false },
  { text: "饺", wordLike: true, pinyin: "jiǎo", planned: false },
  { text: "子", wordLike: true, pinyin: "zǐ", planned: false },
  { text: "。", wordLike: false, planned: false },
];

async function tokenize(b: Backend, language: string, text: string, plannedWords: string[]) {
  const reply = await b.call("tokenize-passage", { language, text, plannedWords });
  if (!isRecord(reply) || !Array.isArray(reply.tokens)) assert.fail("tokenize-passage returned no tokens");
  return reply.tokens;
}

test("tokenize-passage: a zh-CN sentence gives dictionary pinyin for list words, pinyin-pro for the rest, and covers the text", async () => {
  const b = backend();
  try {
    const tokens = await tokenize(b, "zh-CN", ZH_SENTENCE, ["周末"]);
    assert.deepEqual(tokens, ZH_TOKENS);
    assert.equal(tokens.map(token => token.text).join(""), ZH_SENTENCE);
  } finally {
    b.cleanup();
  }
});

test("tokenize-passage: en-US maps an inflected form to its headword and marks the planned word", async () => {
  const b = backend();
  try {
    const text = "She went to the harbor.";
    const tokens = await tokenize(b, "en-US", text, ["harbor"]);
    assert.deepEqual(tokens, [
      { text: "She", wordLike: true, planned: false },
      { text: " ", wordLike: false, planned: false },
      { text: "went", wordLike: true, headword: "go", planned: false },
      { text: " ", wordLike: false, planned: false },
      { text: "to", wordLike: true, planned: false },
      { text: " ", wordLike: false, planned: false },
      { text: "the", wordLike: true, planned: false },
      { text: " ", wordLike: false, planned: false },
      { text: "harbor", wordLike: true, headword: "harbor", planned: true },
      { text: ".", wordLike: false, planned: false },
    ]);
    assert.equal(tokens.map(token => token.text).join(""), text);
  } finally {
    b.cleanup();
  }
});

test("tokenize-passage: empty text has no tokens, whitespace-only text is one non-word token, and digits are not word-like", async () => {
  const b = backend();
  try {
    assert.deepEqual(await tokenize(b, "en-US", "", []), []);
    assert.deepEqual(await tokenize(b, "en-US", "   ", []), [{ text: "   ", wordLike: false, planned: false }]);
    assert.deepEqual(await tokenize(b, "en-US", "42 boats", []), [
      { text: "42", wordLike: false, planned: false },
      { text: " ", wordLike: false, planned: false },
      { text: "boats", wordLike: true, planned: false },
    ]);
  } finally {
    b.cleanup();
  }
});

test("tokenize-passage: a Latin word in zh-CN text is word-like with no headword, even when the list holds it", async () => {
  const b = backend();
  try {
    const tokens = await tokenize(b, "zh-CN", "我爱café。", []);
    assert.deepEqual(tokens, [
      { text: "我", wordLike: true, pinyin: "wǒ", planned: false },
      { text: "爱", wordLike: true, pinyin: "ài", planned: false },
      { text: "café", wordLike: true, planned: false },
      { text: "。", wordLike: false, planned: false },
    ]);
  } finally {
    b.cleanup();
  }
});

test("record-tapped-word banks the headword as learning exactly once", async () => {
  const b = backend();
  try {
    assert.deepEqual(await b.call("record-tapped-word", { language: "en-US", word: "went" }), { status: "saved" });
    assert.deepEqual(await b.call("record-tapped-word", { language: "en-US", word: "went" }), { status: "saved" });
    const stored = readLearner(b.dataDirectory);
    assert.deepEqual(stored.locales, { "en-US": { words: [{ word: "go", status: "learning" }], passages: [] } });
  } finally {
    b.cleanup();
  }
});

test("record-tapped-word leaves a known word known and adds nothing for a non-list word", async () => {
  const paths = fixturePaths();
  writeLearner(paths.dataDirectory, { "en-US": { words: [{ word: "go", status: "known" }], passages: [] } });
  const b = backend(paths);
  try {
    const enLocale = { words: [{ word: "go", status: "known" }], passages: [] };
    assert.deepEqual(await b.call("record-tapped-word", { language: "en-US", word: "went" }), { status: "saved" });
    assert.deepEqual(readLearner(b.dataDirectory).locales["en-US"], enLocale);
    assert.deepEqual(await b.call("record-tapped-word", { language: "en-US", word: "sailboat" }), { status: "no-entry" });
    assert.deepEqual(readLearner(b.dataDirectory).locales["en-US"], enLocale);
  } finally {
    b.cleanup();
  }
});

test("record-tapped-word reports a failed bank write in its result instead of throwing", async () => {
  const paths = fixturePaths();
  // A directory in the profile's place makes every learner.json read and write fail.
  fs.mkdirSync(path.join(paths.dataDirectory, "learner.json"));
  const b = backend(paths);
  try {
    assert.deepEqual(await b.call("record-tapped-word", { language: "en-US", word: "went" }), {
      status: "unavailable",
      reason: "The learner record could not be saved.",
    });
  } finally {
    b.cleanup();
  }
});

test("reader preferences default to showing pinyin, and a saved false survives a new activation", async () => {
  const paths = fixturePaths();
  const first = backend(paths);
  try {
    assert.deepEqual(await first.call("get-reader-preferences"), { showPinyin: true });
    assert.deepEqual(await first.call("set-reader-preferences", { showPinyin: false }), { showPinyin: false });
    assert.deepEqual(readLearner(paths.dataDirectory).preferences, { showPinyin: false });
  } finally {
    first.cleanup();
  }
  const second = backend(paths);
  try {
    assert.deepEqual(await second.call("get-reader-preferences"), { showPinyin: false });
  } finally {
    second.cleanup();
  }
});

test("set-reader-preferences rejects a non-boolean showPinyin", async () => {
  const b = backend();
  try {
    await assert.rejects(b.call("set-reader-preferences", { showPinyin: "yes" }), /Expected showPinyin to be true or false\./);
  } finally {
    b.cleanup();
  }
});

type ReaderFixture = {
  document: Document;
  container: HTMLElement;
  signal: AbortController;
  wordButtons: () => HTMLButtonElement[];
};

/** A passage reader mounted into a fresh document, its `call` routed to the activated backend handlers. */
function readerFixture(
  b: Backend,
  locale: "en-US" | "zh-CN",
  text: string,
  plannedWords: string[],
  highlightPlanned: boolean,
): ReaderFixture {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  document.body.append(container);
  const signal = new AbortController();
  mountPassageReader(container, { call: b.call, locale, text, plannedWords, highlightPlanned, signal: signal.signal });
  const wordButtons = () => [...container.querySelectorAll<HTMLButtonElement>("button.lh-coach-passage-reader__word")];
  return { document, container, signal, wordButtons };
}

function wordButton(container: HTMLElement, word: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button.lh-coach-passage-reader__word")]
    .find(candidate => candidate.querySelector(".lh-coach-passage-reader__characters")?.textContent === word);
  assert.ok(button, `missing the "${word}" word button`);
  return button;
}

const pinyinRows = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".lh-coach-passage-reader__pinyin")];
const toggleOf = (container: HTMLElement) => container.querySelector<HTMLInputElement>(".lh-coach-passage-reader__toggle-input");

/** The passage text as rendered: each button contributes its characters, every other node its own text. */
function renderedText(container: HTMLElement): string {
  const body = container.querySelector(".lh-coach-passage-reader__text");
  assert.ok(body, "missing the reader text");
  return [...body.childNodes].map(node => node.nodeName === "BUTTON"
    ? ((node as HTMLElement).querySelector(".lh-coach-passage-reader__characters")?.textContent ?? "")
    : (node.textContent ?? "")).join("");
}

test("a zh-CN reader shows a pinyin row with a switch, taps open the dictionary card, and punctuation is not a button", async () => {
  const b = backend();
  const f = readerFixture(b, "zh-CN", ZH_SENTENCE, ["周末"], true);
  try {
    await waitFor(() => f.wordButtons().length === 5, "the five word tokens");
    const toggle = toggleOf(f.container);
    assert.ok(toggle, "the Show pinyin switch exists");
    assert.equal(toggle.checked, true);
    const weekend = wordButton(f.container, "周末");
    assert.equal(weekend.querySelector(".lh-coach-passage-reader__pinyin")?.textContent, "zhōu mò");
    assert.ok(pinyinRows(f.container).every(row => !row.hidden), "pinyin starts visible");
    assert.equal(renderedText(f.container), ZH_SENTENCE, "the buttons and plain text cover the passage");

    toggle.checked = false;
    toggle.dispatchEvent(new f.document.defaultView!.Event("change"));
    assert.ok(pinyinRows(f.container).every(row => row.hidden), "the switch hides the pinyin row");

    weekend.click();
    const card = () => f.container.querySelector(".lh-coach-word-card");
    await waitFor(() => Boolean(card() && card()!.childElementCount > 0), "the weekend card");
    const cardText = card()!.textContent ?? "";
    assert.match(cardText, /周末/);
    assert.match(cardText, /HSK 3/);
    assert.match(cardText, /zhōu mò/);
    assert.match(cardText, /weekend/);
  } finally {
    b.cleanup();
  }
});

test("the hidden pinyin row stays hidden after the view is mounted again on a re-activated backend", async () => {
  const paths = fixturePaths();
  const first = backend(paths);
  try {
    const f = readerFixture(first, "zh-CN", ZH_SENTENCE, ["周末"], false);
    await waitFor(() => f.wordButtons().length === 5, "tokens");
    const toggle = toggleOf(f.container)!;
    toggle.checked = false;
    toggle.dispatchEvent(new f.document.defaultView!.Event("change"));
    await waitFor(() => Boolean(readLearner(paths.dataDirectory).preferences), "the saved preference");
  } finally {
    first.cleanup();
  }
  const second = backend(paths);
  try {
    const f = readerFixture(second, "zh-CN", ZH_SENTENCE, ["周末"], false);
    const toggle = toggleOf(f.container)!;
    await waitFor(() => f.wordButtons().length === 5 && !toggle.checked, "the remounted reader remembering the switch");
    assert.ok(pinyinRows(f.container).every(row => row.hidden), "the pinyin row stays hidden");
  } finally {
    second.cleanup();
  }
});

test("planned words carry data-planned only when highlightPlanned is true", async () => {
  const b = backend();
  try {
    const highlighted = readerFixture(b, "zh-CN", ZH_SENTENCE, ["周末"], true);
    await waitFor(() => highlighted.wordButtons().length === 5, "tokens");
    const planned = [...highlighted.container.querySelectorAll("[data-planned]")]
      .map(element => element.querySelector(".lh-coach-passage-reader__characters")?.textContent);
    assert.deepEqual(planned, ["周末"]);

    const plain = readerFixture(b, "zh-CN", ZH_SENTENCE, ["周末"], false);
    await waitFor(() => plain.wordButtons().length === 5, "tokens");
    assert.equal(plain.container.querySelectorAll("[data-planned]").length, 0, "no highlight without the flag");
  } finally {
    b.cleanup();
  }
});

test("a token with no entry shows 'no dictionary entry', and an en-US reader has no switch", async () => {
  const b = backend();
  try {
    const f = readerFixture(b, "zh-CN", ZH_SENTENCE, ["周末"], false);
    await waitFor(() => f.wordButtons().length === 5, "tokens");
    wordButton(f.container, "饺").click();
    await waitFor(() => Boolean(f.container.querySelector(".lh-coach-word-card")), "the dumpling card");
    assert.match(f.container.querySelector(".lh-coach-word-card")!.textContent ?? "", /no dictionary entry/);

    const en = readerFixture(b, "en-US", "She went to the harbor.", ["harbor"], true);
    await waitFor(() => en.wordButtons().length === 5, "the English tokens");
    assert.equal(en.container.querySelector(".lh-coach-passage-reader__toggle"), null, "no pinyin switch");
    assert.equal(en.container.querySelectorAll(".lh-coach-passage-reader__pinyin").length, 0, "no pinyin rows");
  } finally {
    b.cleanup();
  }
});

test("a failed bank write never blocks the card: the reader ignores the recorded failure", async () => {
  const paths = fixturePaths();
  fs.mkdirSync(path.join(paths.dataDirectory, "learner.json"));
  const b = backend(paths);
  try {
    const f = readerFixture(b, "zh-CN", ZH_SENTENCE, ["周末"], true);
    await waitFor(() => f.wordButtons().length === 5, "tokens");
    wordButton(f.container, "周末").click();
    await waitFor(() => Boolean(f.container.querySelector(".lh-coach-word-card")), "the card despite the failed save");
    assert.match(f.container.querySelector(".lh-coach-word-card")!.textContent ?? "", /weekend/);
  } finally {
    b.cleanup();
  }
});


test("tokenize-passage: non-list polyphonic compounds retain contextual readings", async () => {
  const b = backend();
  try {
    const tokens = await tokenize(b, "zh-CN", "重逢音乐", []);
    assert.equal(tokens.map(token => token.text).join(""), "重逢音乐");
    assert.deepEqual(tokens.map(token => token.pinyin), ["chóng", "féng", "yīn", "yuè"]);
  } finally { b.cleanup(); }
});

test("tokenize-passage: Unicode letter runs in zh-CN are tappable, digits and punctuation stay plain", async () => {
  const b = backend();
  try {
    const tokens = await tokenize(b, "zh-CN", "我Привет42。", []);
    assert.deepEqual(tokens.slice(1), [
      { text: "Привет", wordLike: true, planned: false },
      { text: "42", wordLike: false, planned: false },
      { text: "。", wordLike: false, planned: false },
    ]);
  } finally { b.cleanup(); }
});

test("async preference init never flashes saved-hidden pinyin on remount or reverts a local toggle", async () => {
  const b = backend();
  try {
    await b.call("set-reader-preferences", { showPinyin: false });
    for (const localToggle of [false, true]) {
      let resolve!: (reply: unknown) => void;
      const preference = new Promise<unknown>(done => { resolve = done; });
      const f = readerFixture({ ...b, call: (op, input) => op === "get-reader-preferences" ? preference : b.call(op, input) }, "zh-CN", ZH_SENTENCE, [], false);
      await new Promise(done => setTimeout(done, 20));
      assert.ok(pinyinRows(f.container).every(row => row.hidden), "no visible pinyin before saved preference arrives");
      if (localToggle) {
        const toggle = toggleOf(f.container)!;
        toggle.checked = false;
        toggle.dispatchEvent(new f.document.defaultView!.Event("change"));
      }
      resolve({ showPinyin: localToggle });
      await new Promise(done => setTimeout(done, 20));
      assert.ok(f.wordButtons().length > 0);
      assert.equal(toggleOf(f.container)!.checked, false);
      assert.ok(pinyinRows(f.container).every(row => row.hidden));
    }
  } finally { b.cleanup(); }
});

test("malformed token replies keep plain text readable without unhandled rejections", async () => {
  const b = backend();
  try {
    for (const bad of [null, { text: 3, wordLike: true, planned: false }, { text: "x", wordLike: "yes", planned: false }, { text: "x", wordLike: true, planned: 1 }, { text: "x", wordLike: true, planned: false, pinyin: {} }]) {
      const f = readerFixture({ ...b, call: async () => ({ tokens: [ZH_TOKENS[0], bad] }) }, "en-US", "Readable passage", [], false);
      await new Promise(done => setTimeout(done, 10));
      assert.equal(renderedText(f.container), "Readable passage");
      assert.equal(f.wordButtons().length, 0);
    }
  } finally { b.cleanup(); }
});

test("a rejected preference save restores the persisted switch and row state", async () => {
  const b = backend();
  try {
    const f = readerFixture({ ...b, call: (op, input) => op === "set-reader-preferences" ? Promise.reject(new Error("write failed")) : b.call(op, input) }, "zh-CN", ZH_SENTENCE, [], false);
    await waitFor(() => f.wordButtons().length === 5, "tokens");
    const toggle = toggleOf(f.container)!;
    toggle.checked = false;
    toggle.dispatchEvent(new f.document.defaultView!.Event("change"));
    await new Promise(done => setTimeout(done, 10));
    assert.equal(toggle.checked, true);
    assert.ok(pinyinRows(f.container).every(row => !row.hidden));
  } finally { b.cleanup(); }
});

test("tokenize-passage: a list word carries the dictionary's pinyin even where pinyin-pro reads it differently", async () => {
  const b = backend();
  try {
    const tokens = await tokenize(b, "zh-CN", "我等你一会儿。", []);
    assert.deepEqual(tokens.find(token => token.text === "一会儿"), { text: "一会儿", wordLike: true, pinyin: "yíhuìr", headword: "一会儿", planned: false });
    const f = readerFixture(b, "zh-CN", "我等你一会儿。", [], false);
    await waitFor(() => f.wordButtons().length === 4, "the four word tokens");
    assert.equal(wordButton(f.container, "一会儿").querySelector(".lh-coach-passage-reader__pinyin")?.textContent, "yíhuìr");
  } finally {
    b.cleanup();
  }
});

test("tokenize-passage: a list word the real segmenter splits (不|客气) is one token", async () => {
  const b = backend();
  try {
    assert.deepEqual(await tokenize(b, "zh-CN", "不客气。", []), [
      { text: "不客气", wordLike: true, pinyin: "bú kè qi", headword: "不客气", planned: false },
      { text: "。", wordLike: false, planned: false },
    ]);
  } finally {
    b.cleanup();
  }
});

test("tokenize-passage: a planned inflected form marks every form of its headword", async () => {
  const b = backend();
  try {
    const tokens = await tokenize(b, "en-US", "She went home; they go too.", ["went"]);
    assert.deepEqual(tokens.filter(token => token.planned).map(token => token.text), ["went", "go"]);
  } finally {
    b.cleanup();
  }
});

test("tapping a list word in the mounted reader banks it as learning", async () => {
  const b = backend();
  const f = readerFixture(b, "zh-CN", ZH_SENTENCE, ["周末"], true);
  try {
    await waitFor(() => f.wordButtons().length === 5, "tokens");
    wordButton(f.container, "周末").click();
    const learnerFile = path.join(b.dataDirectory, "learner.json");
    await waitFor(() => fs.existsSync(learnerFile)
      && isDeepStrictEqual(readLearner(b.dataDirectory).locales["zh-CN"]?.words, [{ word: "周末", status: "learning" }]), "周末 in the zh-CN bank");
  } finally {
    f.signal.abort();
    b.cleanup();
  }
});

test("saving the pinyin preference keeps the word bank, and a bank write keeps the preference", async () => {
  const paths = fixturePaths();
  const enLocale = { words: [{ word: "go", status: "known" }], passages: [{ mode: "read-first", score: 2, at: 1 }] };
  writeLearner(paths.dataDirectory, { "en-US": enLocale });
  const b = backend(paths);
  try {
    await b.call("set-reader-preferences", { showPinyin: false });
    assert.deepEqual(readLearner(paths.dataDirectory).locales, { "en-US": enLocale }, "the preference write keeps the bank and passages");

    assert.deepEqual(await b.call("record-tapped-word", { language: "en-US", word: "harbor" }), { status: "saved" });
    const stored = readLearner(paths.dataDirectory);
    assert.deepEqual(stored.locales["en-US"].words, [...enLocale.words, { word: "harbor", status: "learning" }]);
    assert.deepEqual(stored.preferences, { showPinyin: false }, "the bank write keeps the preference");
  } finally {
    b.cleanup();
  }
  const again = backend(paths);
  try {
    assert.deepEqual(await again.call("get-reader-preferences"), { showPinyin: false });
  } finally {
    again.cleanup();
  }
});

test("a learner.json whose preferences are malformed is unreadable", async () => {
  for (const preferences of ["hide", { showPinyin: "no" }]) {
    const paths = fixturePaths();
    fs.writeFileSync(path.join(paths.dataDirectory, "learner.json"), JSON.stringify({ version: 1, locales: {}, preferences }));
    const b = backend(paths);
    try {
      await assert.rejects(b.call("get-reader-preferences"), /The learner profile could not be read\./, JSON.stringify(preferences));
    } finally {
      b.cleanup();
    }
  }
});

test("a second tap on the same word closes its card", async () => {
  const b = backend();
  const f = readerFixture(b, "zh-CN", ZH_SENTENCE, ["周末"], true);
  try {
    await waitFor(() => f.wordButtons().length === 5, "tokens");
    const weekend = wordButton(f.container, "周末");
    weekend.click();
    await waitFor(() => Boolean(f.container.querySelector(".lh-coach-passage-reader__word-card")), "the card");
    weekend.click();
    assert.equal(f.container.querySelectorAll(".lh-coach-passage-reader__word-card").length, 0, "the card is closed");
    assert.equal(weekend.getAttribute("aria-expanded"), "false");
  } finally {
    f.signal.abort();
    b.cleanup();
  }
});
