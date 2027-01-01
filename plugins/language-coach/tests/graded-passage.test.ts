import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type {
  PluginBackendContext,
  PluginInstructions,
  PluginQuestionAnswerValidationContext,
  PluginQuestionGradingContext,
  PluginQuestionTypeDefinition,
  PluginQuestionValidationContext,
} from "learnharness-plugin-api";
import { activate } from "../src/backend.ts";
import { checkPassage, mandarinSegments, type PassageSegmenter } from "../src/passage-coverage.ts";
import { PASSAGE_RECORD_UNAVAILABLE, type PassageAnswer, type PassagePayload, type PassageQuestion, type PassageResult } from "../src/passage-contract.ts";
import { setMandarinReadings } from "../src/mandarin-readings.ts";
import { expectedPronunciation, pronunciationFor } from "../src/pronunciation.ts";
import { loadVocabulary, lookupWord } from "../src/vocab-lookup.ts";
import { PASSAGE_EN_VOCAB, PASSAGE_ZH_GLOSSES, PASSAGE_ZH_VOCAB } from "./fixtures/passage-vocab.ts";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });

const QUESTIONS: PassageQuestion[] = [
  { question: "Where does the ferry go?", options: ["North", "South", "East", "West"], correctIndex: 0 },
  { question: "What waits in the harbor?", options: ["The boat", "The ferry", "The cargo", "The deck"], correctIndex: 1 },
  { question: "Who boards the ferry?", options: ["Nobody", "The crew", "Ana", "The deck"], correctIndex: 2 },
];

/** Three planned words each used twice, at or above the A2 working band used by the en-US tests. */
const PLANNED_3 = ["ferry", "ferry", "harbor", "harbor", "cargo", "cargo"];
const ZH_PLANNED_3 = ["周末", "周末", "经济", "经济", "环境", "环境"];

const PINYIN_SENTENCE = "我的朋友喜欢吃饺子，谢谢。";
const zhReadings = () => ({ word: expectedPronunciation("朋友", "zh-CN"), sentence: pronunciationFor(PINYIN_SENTENCE, "zh-CN") });
/** Taken at import, before any test segments: pinyin-pro's dictionaries are process-wide, so a leak shows as a difference. */
const READINGS_BEFORE_SEGMENTATION = zhReadings();

function tempFolder(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporary.push(directory);
  return directory;
}

/** The committed fixture vocabulary written into the production loader's layout: <root>/plugin/vocab and <root>/data. */
function passageFixture(options: { withoutVocab?: boolean } = {}) {
  const root = tempFolder("passage-");
  const directory = path.join(root, "plugin");
  if (!options.withoutVocab) {
    const vocab = path.join(directory, "vocab");
    fs.mkdirSync(vocab, { recursive: true });
    fs.writeFileSync(path.join(vocab, "en-US.json"), JSON.stringify(PASSAGE_EN_VOCAB));
    fs.writeFileSync(path.join(vocab, "zh-CN.json"), JSON.stringify(PASSAGE_ZH_VOCAB));
    fs.writeFileSync(path.join(vocab, "zh-CN-glosses.json"), JSON.stringify(PASSAGE_ZH_GLOSSES));
  }
  const dataDirectory = path.join(root, "data");
  fs.mkdirSync(dataDirectory, { recursive: true });
  return { directory, dataDirectory };
}

function writeLearner(dataDirectory: string, locales: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dataDirectory, "learner.json"), `${JSON.stringify({ version: 1, locales })}\n`);
}

type PassageBackend = {
  call: (name: string, input?: unknown) => Promise<unknown>;
  passage: PluginQuestionTypeDefinition;
  teacherInstructions: string;
  cleanup: () => void;
  directory: string;
  dataDirectory: string;
};

type PassageBackendOptions = { segmenter?: PassageSegmenter; withoutVocab?: boolean; now?: () => number };

/** A backend activated exactly as backend.test.ts does, over the committed fixture vocabulary. */
function passageBackend(options: PassageBackendOptions = {}): PassageBackend {
  const { directory, dataDirectory } = passageFixture({ withoutVocab: options.withoutVocab });
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  let passage: PluginQuestionTypeDefinition | undefined;
  const teacherInstructions: string[] = [];
  const ctx = {
    directory,
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType(value: PluginQuestionTypeDefinition) {
      if (value.id === "graded-passage") passage = value;
      return () => { if (value.id === "graded-passage") passage = undefined; };
    },
    registerProblemType() {
      return () => {};
    },
    registerInstructions(value: PluginInstructions) {
      if (value.agents.includes("teacher")) teacherInstructions.push(value.text);
      return () => {};
    },
    registerTools() {
      return () => {};
    },
  } as unknown as PluginBackendContext;
  const cleanup = activate(ctx, { segmenter: options.segmenter, now: options.now });
  const call = async (name: string, input?: unknown) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Missing handler ${name}`);
    return handler(input);
  };
  return {
    call,
    get passage() {
      if (!passage) throw new Error("The graded-passage question type is not registered.");
      return passage;
    },
    teacherInstructions: teacherInstructions.join(" "),
    cleanup,
    directory,
    dataDirectory,
  };
}

function payload(overrides: Partial<PassagePayload>): PassagePayload {
  return { language: "en-US", text: "", plannedWords: [], names: [], questions: QUESTIONS, mode: "read-first", ...overrides };
}

function validateContext(input: PassagePayload): PluginQuestionValidationContext {
  return { chatId: "chat-1", variant: "teach", contractVersion: 1, input: { question: "Read the passage.", payload: input } };
}

function answerContext(input: PassagePayload, answer: PassageAnswer): PluginQuestionAnswerValidationContext {
  return { ...validateContext(input), questionId: "question-1", answer };
}

function gradingContext(input: PassagePayload, answer: PassageAnswer): PluginQuestionGradingContext {
  return { ...answerContext(input, answer), signal: new AbortController().signal };
}

/** An en-US passage built from fixture words: `known` copies of the band-1 filler "water", the planned occurrences, and "the" unknowns. */
function enText(known: number, plannedOccurrences: string[], unknowns: string[] = []): string {
  return Array(known).fill("water").concat(plannedOccurrences, unknowns).join(" ");
}

async function validated(backend: PassageBackend, input: PassagePayload): Promise<string[]> {
  const problems = backend.passage.validateQuestion!(validateContext(input));
  assert.ok(problems, `the passage should have been rejected: ${JSON.stringify(input.text)}`);
  return problems;
}

async function setEnLevel(backend: PassageBackend, level: number): Promise<void> {
  await backend.call("save-learner-profile", { locale: "en-US", workingLevel: level });
}

async function setZhLevel(backend: PassageBackend, level: number): Promise<void> {
  await backend.call("save-learner-profile", { locale: "zh-CN", workingLevel: level });
}

test("story 3: a 150-token passage with 6 planned words is rejected with the plan count, the single use and 92% coverage", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    // 5 planned words twice, one once: 11 planned occurrences; 128 known + 11 unknown "the" -> 128/139 = 92.1%.
    const occurrences = ["ferry", "ferry", "harbor", "harbor", "cargo", "cargo", "deck", "deck", "port", "port", "sail"];
    const problems = await validated(backend, payload({
      text: enText(128, occurrences, Array(11).fill("the")),
      plannedWords: ["ferry", "harbor", "cargo", "deck", "port", "sail"],
    }));
    assert.ok(problems.includes("Plan 3 to 5 new words, got 6."));
    assert.ok(problems.includes('Planned word "sail" used 1 time, needs 2.'));
    assert.ok(problems.includes('Coverage is 92%, needs 95%. Unknown tokens: "the".'));
  } finally {
    backend.cleanup();
  }
});

test("story 3: the rewrite with 4 planned words used twice is accepted at 96%", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    // 137 known + 8 planned occurrences + 5 unknown: 137/142 = 96.5%.
    const text = enText(137, ["ferry", "ferry", "harbor", "harbor", "cargo", "cargo", "deck", "deck"], Array(5).fill("the"));
    assert.equal(backend.passage.validateQuestion!(validateContext(payload({ text, plannedWords: ["ferry", "harbor", "cargo", "deck"] }))), undefined);
  } finally {
    backend.cleanup();
  }
});

test("the coverage boundary: 114 of 120 remaining tokens pass at 95% and 113 reject at 94%", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    assert.equal(backend.passage.validateQuestion!(validateContext(payload({ text: enText(114, PLANNED_3, Array(6).fill("the")), plannedWords: ["ferry", "harbor", "cargo"] }))), undefined);
    const problems = await validated(backend, payload({ text: enText(113, PLANNED_3, Array(7).fill("the")), plannedWords: ["ferry", "harbor", "cargo"] }));
    assert.ok(problems.includes('Coverage is 94%, needs 95%. Unknown tokens: "the".'));
  } finally {
    backend.cleanup();
  }
});

test("planned occurrences are exempt: using a planned word 5 times does not change the percentage", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    // ferry five times, two others twice: 9 exempt occurrences, so 114 known of 120 remaining stays 95%.
    const occurrences = ["ferry", "ferry", "ferry", "ferry", "ferry", "harbor", "harbor", "cargo", "cargo"];
    const text = enText(114, occurrences, Array(6).fill("the"));
    assert.equal(backend.passage.validateQuestion!(validateContext(payload({ text, plannedWords: ["ferry", "harbor", "cargo"] }))), undefined);
  } finally {
    backend.cleanup();
  }
});

test("a planned word used once is rejected even at 100% coverage", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const text = enText(115, ["ferry", "harbor", "harbor", "cargo", "cargo"]);
    const problems = await validated(backend, payload({ text, plannedWords: ["ferry", "harbor", "cargo"] }));
    assert.ok(problems.includes('Planned word "ferry" used 1 time, needs 2.'));
    assert.ok(!problems.some(problem => problem.startsWith("Coverage")), "100% coverage stays quiet");
  } finally {
    backend.cleanup();
  }
});

test("en-US length: 119 and 201 word tokens reject while 120 and 200 pass, and digits do not count", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const of = (water: number, digits = "") => payload({
      text: enText(water, PLANNED_3) + (digits ? ` ${digits}` : ""),
      plannedWords: ["ferry", "harbor", "cargo"],
    });
    assert.ok((await validated(backend, of(113))).includes("Text has 119 words, needs 120 to 200."));
    assert.ok((await validated(backend, of(113, "123 456"))).includes("Text has 119 words, needs 120 to 200."));
    assert.equal(backend.passage.validateQuestion!(validateContext(of(114))), undefined);
    assert.ok((await validated(backend, of(195))).includes("Text has 201 words, needs 120 to 200."));
    assert.equal(backend.passage.validateQuestion!(validateContext(of(194))), undefined);
    assert.equal(backend.passage.validateQuestion!(validateContext(of(194, "123 456"))), undefined);
  } finally {
    backend.cleanup();
  }
});

test("en-US length counts a declared name as one word: 119 words with a name reject, 120 pass", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    // 112 fillers + 6 planned occurrences + the name: the name is masked out of the tokens, but it is still a word.
    const short = payload({ text: enText(112, PLANNED_3, ["Ana"]), plannedWords: ["ferry", "harbor", "cargo"], names: ["Ana"] });
    assert.ok((await validated(backend, short)).includes("Text has 119 words, needs 120 to 200."));
    const exact = payload({ text: enText(113, PLANNED_3, ["Ana"]), plannedWords: ["ferry", "harbor", "cargo"], names: ["Ana"] });
    assert.equal(backend.passage.validateQuestion!(validateContext(exact)), undefined);
  } finally {
    backend.cleanup();
  }
});

test("zh-CN length: 99 and 201 Han characters reject and 100 and 200 pass; punctuation, digits and Latin do not count", async () => {
  const backend = passageBackend();
  try {
    await setZhLevel(backend, 3);
    const of = (han: number, extra = "") => payload({
      language: "zh-CN",
      text: Array(han - 12).fill("水").join("") + ZH_PLANNED_3.join("") + extra,
      plannedWords: ["周末", "经济", "环境"],
    });
    assert.ok((await validated(backend, of(99))).includes("Text has 99 characters, needs 100 to 200."));
    assert.ok((await validated(backend, of(99, "。123hello"))).includes("Text has 99 characters, needs 100 to 200."));
    assert.equal(backend.passage.validateQuestion!(validateContext(of(100))), undefined);
    assert.ok((await validated(backend, of(201))).includes("Text has 201 characters, needs 100 to 200."));
    assert.equal(backend.passage.validateQuestion!(validateContext(of(200))), undefined);
  } finally {
    backend.cleanup();
  }
});

test("2 and 6 planned words reject with the plan count", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const two = payload({ text: enText(114, ["ferry", "ferry", "harbor", "harbor"]), plannedWords: ["ferry", "harbor"] });
    assert.ok((await validated(backend, two)).includes("Plan 3 to 5 new words, got 2."));
    const six = payload({ text: enText(128, ["ferry", "ferry", "harbor", "harbor", "cargo", "cargo", "deck", "deck", "port", "port", "sail"], Array(11).fill("the")), plannedWords: ["ferry", "harbor", "cargo", "deck", "port", "sail"] });
    assert.ok((await validated(backend, six)).includes("Plan 3 to 5 new words, got 6."));
  } finally {
    backend.cleanup();
  }
});

test("duplicate planned words after mapping reject: case and inflected forms", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const caseText = enText(114, ["Ferry", "Ferry", "ferry", "ferry", "harbor", "harbor"]);
    const caseProblems = await validated(backend, payload({ text: caseText, plannedWords: ["Ferry", "ferry", "harbor"] }));
    assert.ok(caseProblems.includes('Planned word "ferry" is duplicated.'));
    // The canonical headword is named, so listing the surfaces the other way round gives the same problems.
    assert.deepEqual(await validated(backend, payload({ text: caseText, plannedWords: ["ferry", "Ferry", "harbor"] })), caseProblems);
    const formText = enText(114, ["ferry", "ferry", "ferries", "ferries", "harbor", "harbor"]);
    const formProblems = await validated(backend, payload({ text: formText, plannedWords: ["ferry", "ferries", "harbor"] }));
    assert.ok(formProblems.includes('Planned word "ferry" is duplicated.'));
    assert.deepEqual(await validated(backend, payload({ text: formText, plannedWords: ["ferries", "ferry", "harbor"] })), formProblems);
  } finally {
    backend.cleanup();
  }
});

test("a planned word below the working band rejects", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const text = enText(114, ["hello", "hello", "harbor", "harbor", "cargo", "cargo"]);
    const problems = await validated(backend, payload({ text, plannedWords: ["hello", "harbor", "cargo"] }));
    assert.ok(problems.includes('Planned word "hello" is below the learner\'s level.'));
  } finally {
    backend.cleanup();
  }
});

test("a planned word the bank holds as known rejects, while one it holds as learning is accepted", async () => {
  const backend = passageBackend();
  try {
    const text = enText(114, PLANNED_3);
    writeLearner(backend.dataDirectory, { "en-US": { interests: [], workingLevel: 2, words: [{ word: "ferry", status: "known" }], passages: [] } });
    const knownProblems = await validated(backend, payload({ text, plannedWords: ["ferry", "harbor", "cargo"] }));
    assert.ok(knownProblems.includes('Planned word "ferry" is already known.'));
    writeLearner(backend.dataDirectory, { "en-US": { interests: [], workingLevel: 2, words: [{ word: "ferry", status: "learning" }], passages: [] } });
    assert.equal(backend.passage.validateQuestion!(validateContext(payload({ text, plannedWords: ["ferry", "harbor", "cargo"] }))), undefined);
    // A learning word leaves the known set even below the band: a learning "water" makes every filler token unknown.
    writeLearner(backend.dataDirectory, { "en-US": { interests: [], workingLevel: 2, words: [{ word: "water", status: "learning" }], passages: [] } });
    const learningFiller = await validated(backend, payload({ text, plannedWords: ["ferry", "harbor", "cargo"] }));
    assert.ok(learningFiller.includes('Coverage is 0%, needs 95%. Unknown tokens: "water".'));
  } finally {
    backend.cleanup();
  }
});

test('an inflected form ("ferries" for "ferry") counts as a use', async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const text = enText(114, ["ferries", "ferries", "harbor", "harbor", "cargo", "cargo"]);
    assert.equal(backend.passage.validateQuestion!(validateContext(payload({ text, plannedWords: ["ferry", "harbor", "cargo"] }))), undefined);
  } finally {
    backend.cleanup();
  }
});

test("a list word at or above the band that is not planned rejects as unknown", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const text = enText(113, PLANNED_3, ["boat"]);
    const problems = await validated(backend, payload({ text, plannedWords: ["ferry", "harbor", "cargo"] }));
    assert.ok(problems.includes('Unknown list word: "boat" (not planned).'));
  } finally {
    backend.cleanup();
  }
});

test("digit runs count as known tokens", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const without = payload({ text: enText(113, PLANNED_3, Array(7).fill("the")), plannedWords: ["ferry", "harbor", "cargo"] });
    assert.ok((await validated(backend, without)).some(problem => problem.startsWith("Coverage is 94%, needs 95%.")));
    const withDigits = payload({ text: enText(113, PLANNED_3, Array(6).fill("the").concat("123")), plannedWords: ["ferry", "harbor", "cargo"] });
    assert.equal(backend.passage.validateQuestion!(validateContext(withDigits)), undefined);
  } finally {
    backend.cleanup();
  }
});

test("en-US names: \"Ana's\" is one known token for the declared name Ana, while lowercase \"ana\" does not match", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    // On the boundary: 113 fillers + the name = 114 known of 120 remaining (95%); a stray "s" token would make it 114 of 121 (94%).
    for (const possessive of ["Ana's", "Ana’s"]) {
      const withName = payload({ text: enText(113, PLANNED_3, [...Array(6).fill("the"), possessive]), plannedWords: ["ferry", "harbor", "cargo"], names: ["Ana"] });
      assert.equal(backend.passage.validateQuestion!(validateContext(withName)), undefined, possessive);
    }
    const lower = payload({ text: enText(114, PLANNED_3, ["ana"]), plannedWords: ["ferry", "harbor", "cargo"], names: ["Ana"] });
    assert.deepEqual(backend.passage.validateQuestion!(validateContext(lower)), ['Declared name "Ana" does not appear in the text.']);
  } finally {
    backend.cleanup();
  }
});

test("a name that is absent from the text rejects with the exact message", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const input = payload({ text: enText(114, PLANNED_3), plannedWords: ["ferry", "harbor", "cargo"], names: ["Ana"] });
    assert.deepEqual(backend.passage.validateQuestion!(validateContext(input)), ['Declared name "Ana" does not appear in the text.']);
  } finally {
    backend.cleanup();
  }
});

test("a name listed twice is one name: the passage is checked once and the name is not reported as absent", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const input = payload({ text: enText(114, PLANNED_3, ["Ana"]), plannedWords: ["ferry", "harbor", "cargo"], names: ["Ana", "Ana"] });
    assert.equal(backend.passage.validateQuestion!(validateContext(input)), undefined);
  } finally {
    backend.cleanup();
  }
});

test("a name that is a list word at or above the working band rejects", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const input = payload({ text: enText(114, PLANNED_3, ["harbor"]), plannedWords: ["ferry", "harbor", "cargo"], names: ["harbor"] });
    const problems = await validated(backend, input);
    assert.ok(problems.includes('Declared name "harbor" is a list word at or above the learner\'s level.'));
    // Exactly at the working band ("boat" is band 2 at level 2) also rejects.
    const atBand = payload({ text: enText(114, PLANNED_3, ["boat"]), plannedWords: ["ferry", "harbor", "cargo"], names: ["boat"] });
    assert.ok((await validated(backend, atBand)).includes('Declared name "boat" is a list word at or above the learner\'s level.'));
  } finally {
    backend.cleanup();
  }
});

test("a zh-CN name that segments into characters counts as one known token per occurrence", async () => {
  const backend = passageBackend();
  try {
    await setZhLevel(backend, 3);
    const name = "林小雨明华";
    const base = Array(92).fill("水").join("") + ZH_PLANNED_3.join("");
    const declared = payload({ language: "zh-CN", text: base + name, plannedWords: ["周末", "经济", "环境"], names: [name] });
    assert.equal(backend.passage.validateQuestion!(validateContext(declared)), undefined);
    // Undeclared, the five characters are unknown tokens: 92 of 97 remaining is 94.8%.
    const undeclared = payload({ language: "zh-CN", text: base + name, plannedWords: ["周末", "经济", "环境"] });
    const problems = await validated(backend, undeclared);
    assert.ok(problems.some(problem => problem.startsWith("Coverage is 94%, needs 95%.")));
  } finally {
    backend.cleanup();
  }
});

test("a blank or whitespace-only declared name is rejected by name, in zh-CN without hanging", async () => {
  const backend = passageBackend();
  try {
    await setZhLevel(backend, 3);
    await setEnLevel(backend, 2);
    const zhText = Array(94).fill("水").join("") + ZH_PLANNED_3.join("");
    for (const blank of ["", " "]) {
      const zh = payload({ language: "zh-CN", text: zhText, plannedWords: ["周末", "经济", "环境"], names: [blank] });
      assert.deepEqual(backend.passage.validateQuestion!(validateContext(zh)), ["Declared names must not be blank."]);
      const en = payload({ text: enText(114, PLANNED_3), plannedWords: ["ferry", "harbor", "cargo"], names: ["Ana", blank] });
      assert.deepEqual(backend.passage.validateQuestion!(validateContext(en)), ["Declared names must not be blank."]);
    }
  } finally {
    backend.cleanup();
  }
});

test("checkPassage never matches a blank name: the en-US 113 of 120 passage still rejects at 94% and zh-CN returns", () => {
  const { directory } = passageFixture();
  const vocabulary = loadVocabulary(directory);
  const known = new Set(["water"]);
  // ". " between words gives a blank pattern a zero-width match at every word gap.
  const text = Array(113).fill("water").concat(PLANNED_3, Array(7).fill("the")).join(". ");
  const en = checkPassage({ locale: "en-US", text, plannedWords: ["ferry", "harbor", "cargo"], names: [""], known, lookup: surface => lookupWord(vocabulary, "en-US", surface), workingLevel: 2 });
  assert.ok(!en.accepted && en.problems.includes('Coverage is 94%, needs 95%. Unknown tokens: "the".'), JSON.stringify(en));
  const zh = checkPassage({ locale: "zh-CN", text: "水水周末", plannedWords: [], names: ["", " "], known: new Set(["水"]), lookup: surface => lookupWord(vocabulary, "zh-CN", surface), workingLevel: 3, segmenter: value => [value] });
  assert.ok(!zh.accepted && zh.problems.includes('Declared name "" does not appear in the text.'), JSON.stringify(zh));
});

test("zh-CN re-splits a segment that is two list words together into the two words", () => {
  const { directory } = passageFixture();
  const vocabulary = loadVocabulary(directory);
  const lookup = (surface: string) => lookupWord(vocabulary, "zh-CN", surface);
  const result = checkPassage({
    locale: "zh-CN",
    text: "周末朋友周末朋友",
    plannedWords: ["周末"],
    names: [],
    known: new Set(["朋友"]),
    lookup,
    workingLevel: 3,
    segmenter: text => [text],
  });
  // Only the length and the single-word plan complain: 周末 was used twice through the re-split and 朋友 stayed known.
  assert.deepEqual(result, { accepted: false, problems: ["Text has 8 characters, needs 100 to 200.", "Plan 3 to 5 new words, got 1."] });
});

test("a Latin word in zh-CN text is an unknown token", async () => {
  const backend = passageBackend();
  try {
    await setZhLevel(backend, 3);
    // 94 Han filler characters + 5 Latin unknowns: 94 of 99 remaining is 94.9%.
    const text = Array(94).fill("水").join("") + ZH_PLANNED_3.join("") + Array(5).fill("hello").join(" ");
    const problems = await validated(backend, payload({ language: "zh-CN", text, plannedWords: ["周末", "经济", "环境"] }));
    assert.ok(problems.includes('Coverage is 94%, needs 95%. Unknown tokens: "hello".'));
  } finally {
    backend.cleanup();
  }
});

test("the real segmenter with the modern dictionary splits the golden sentence", () => {
  assert.deepEqual(mandarinSegments("我周末喜欢和朋友一起去公园踢足球。"), ["我", "周末", "喜欢", "和", "朋友", "一起", "去", "公园", "踢", "足球", "。"]);
});

test("zh-CN merges adjacent segments into the longest list word, so a split known word (分|钟) is that word", () => {
  const { directory } = passageFixture();
  const vocabulary = loadVocabulary(directory);
  const zh = vocabulary["zh-CN"];
  assert.ok(zh.status === "ready");
  // Working level 3: every fixture word of band 1 or 2 is known; 钟 (band 3) alone would be an unknown list word.
  const known = new Set([...zh.words].filter(([, data]) => data.band < 3).map(([headword]) => headword));
  const text = "我们分钟鸡蛋牛奶";
  // The real segmenter splits all three words, so the merge (not the dictionary) is what keeps them whole.
  assert.deepEqual(mandarinSegments(text), ["我们", "分", "钟", "鸡", "蛋", "牛", "奶"]);
  const lookup = (surface: string) => lookupWord(vocabulary, "zh-CN", surface);
  const result = checkPassage({ locale: "zh-CN", text, plannedWords: [], names: [], known, lookup, workingLevel: 3 });
  assert.deepEqual(result, { accepted: false, problems: ["Text has 8 characters, needs 100 to 200.", "Plan 3 to 5 new words, got 0."] });
  // The first segment is a list word itself (中), and the longer merge (中国) still wins, so 国 is never a token.
  assert.deepEqual(mandarinSegments("我们中国。"), ["我们", "中", "国", "。"]);
  const china = checkPassage({ locale: "zh-CN", text: "我们中国。", plannedWords: [], names: [], known, lookup, workingLevel: 3 });
  assert.deepEqual(china, { accepted: false, problems: ["Text has 4 characters, needs 100 to 200.", "Plan 3 to 5 new words, got 0."] });
});

test("a zh-CN passage check leaves pinyin-pro's readings for read-aloud and pronunciation unchanged", async () => {
  const backend = passageBackend();
  try {
    await setZhLevel(backend, 3);
    const text = Array(94).fill("水").join("") + ZH_PLANNED_3.join("") + PINYIN_SENTENCE;
    backend.passage.validateQuestion!(validateContext(payload({ language: "zh-CN", text, plannedWords: ["周末", "经济", "环境"] })));
    // Without the word list's corrections, only a dictionary left in pinyin-pro could change these.
    setMandarinReadings({ status: "empty" });
    assert.deepEqual(zhReadings(), READINGS_BEFORE_SEGMENTATION);
    assert.deepEqual(READINGS_BEFORE_SEGMENTATION.word, { kind: "syllables", pinyin: ["péng", "yǒu"] });
  } finally {
    backend.cleanup();
  }
});

test("a segmenter that throws rejects with the single Mandarin unavailable problem", async () => {
  const backend = passageBackend({ segmenter: () => { throw new Error("boom"); } });
  try {
    await setZhLevel(backend, 3);
    const text = Array(94).fill("水").join("") + ZH_PLANNED_3.join("");
    const problems = backend.passage.validateQuestion!(validateContext(payload({ language: "zh-CN", text, plannedWords: ["周末", "经济", "环境"] })));
    assert.deepEqual(problems, ["Mandarin word data is unavailable"]);
  } finally {
    backend.cleanup();
  }
});

test("a Latin word in zh-CN text is unknown even when the list holds it and the bank knows it", () => {
  const { directory } = passageFixture();
  const vocabulary = loadVocabulary(directory);
  // café is a zh-CN list word in the fixture (band 4) and the learner knows it, yet as Latin text it is an unknown token.
  const result = checkPassage({
    locale: "zh-CN",
    text: "水水café",
    plannedWords: [],
    names: [],
    known: new Set(["水", "café"]),
    lookup: surface => lookupWord(vocabulary, "zh-CN", surface),
    workingLevel: 3,
  });
  assert.deepEqual(result, {
    accepted: false,
    problems: ["Text has 2 characters, needs 100 to 200.", "Plan 3 to 5 new words, got 0.", 'Coverage is 66%, needs 95%. Unknown tokens: "café".'],
  });
});

test("structural edge cases each name their problem", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    assert.deepEqual(backend.passage.validateQuestion!(validateContext(payload({ text: "" }))), ["The passage text must not be empty."]);
    assert.deepEqual(backend.passage.validateQuestion!(validateContext(payload({ text: " \n " }))), ["The passage text must not be empty."]);
    assert.deepEqual(backend.passage.validateQuestion!(validateContext(payload({ text: enText(114, PLANNED_3), plannedWords: ["ferry", "harbor", "cargo"] }))), undefined);
    const noPlanned = payload({ text: Array(120).fill("water").join(" ") });
    assert.deepEqual(backend.passage.validateQuestion!(validateContext(noPlanned)), ["Plan 3 to 5 new words, got 0."]);
    const passage = payload({ text: enText(114, PLANNED_3), plannedWords: ["ferry", "harbor", "cargo"] });
    assert.deepEqual(backend.passage.validateQuestion!(validateContext({ ...passage, questions: QUESTIONS.slice(0, 2) })), ["Three questions are required, got 2."]);
    const shortOptions = QUESTIONS.map((question, index) => index === 0 ? { ...question, options: question.options.slice(0, 3) } : question);
    assert.deepEqual(backend.passage.validateQuestion!(validateContext({ ...passage, questions: shortOptions })), ["Each question needs 4 options, got 3."]);
    const badIndex = QUESTIONS.map((question, index) => index === 0 ? { ...question, correctIndex: 4 } : question);
    assert.deepEqual(backend.passage.validateQuestion!(validateContext({ ...passage, questions: badIndex })), ["Each correctIndex must be a whole number from 0 to 3."]);
  } finally {
    backend.cleanup();
  }
});

test("no working level asks the model to get the level from the learner", async () => {
  const backend = passageBackend();
  try {
    const input = payload({ text: enText(114, PLANNED_3), plannedWords: ["ferry", "harbor", "cargo"] });
    assert.deepEqual(backend.passage.validateQuestion!(validateContext(input)), ["The learner has no working level yet. Ask the learner for their level, and tell them to set it in Language coach settings or in Read or listen."]);
  } finally {
    backend.cleanup();
  }
});

test("missing word data rejects", async () => {
  const backend = passageBackend({ withoutVocab: true });
  try {
    await setEnLevel(backend, 2);
    const input = payload({ text: enText(114, PLANNED_3), plannedWords: ["ferry", "harbor", "cargo"] });
    assert.deepEqual(backend.passage.validateQuestion!(validateContext(input)), ["The word data is unavailable."]);
  } finally {
    backend.cleanup();
  }
});

test("the problems do not depend on the order the planned words are listed", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    const text = enText(114, ["hello", "hello", "harbor", "harbor", "cargo", "cargo", "x", "x"]);
    const forward = backend.passage.validateQuestion!(validateContext(payload({ text, plannedWords: ["hello", "harbor", "cargo", "x"] })));
    const reversed = backend.passage.validateQuestion!(validateContext(payload({ text, plannedWords: ["x", "cargo", "harbor", "hello"] })));
    assert.deepEqual(forward, reversed);
  } finally {
    backend.cleanup();
  }
});

test("gradeAnswer scores right/wrong/right and banks the planned headwords once", async () => {
  const backend = passageBackend({ now: () => 1_700_000_000_000 });
  try {
    await setEnLevel(backend, 2);
    const input = payload({ text: enText(114, PLANNED_3), plannedWords: ["ferries", "harbor", "cargo"] });
    const result = backend.passage.gradeAnswer!(gradingContext(input, { choices: [0, 0, 2] })) as PassageResult;
    assert.deepEqual(result, { status: "ok", version: 1, score: 2 / 3, correct: [true, false, true], plannedWords: ["ferry", "harbor", "cargo"] });
    const stored = JSON.parse(fs.readFileSync(path.join(backend.dataDirectory, "learner.json"), "utf8"));
    assert.deepEqual(stored.locales["en-US"].passages, [{ mode: "read-first", score: 2 / 3, at: 1_700_000_000_000 }]);
    assert.deepEqual(stored.locales["en-US"].words, [
      { word: "ferry", status: "learning" },
      { word: "harbor", status: "learning" },
      { word: "cargo", status: "learning" },
    ]);
    // Grading it again adds one history record but no new bank entries.
    backend.passage.gradeAnswer!(gradingContext(input, { choices: [0, 0, 2] }));
    const again = JSON.parse(fs.readFileSync(path.join(backend.dataDirectory, "learner.json"), "utf8"));
    assert.equal(again.locales["en-US"].passages.length, 2);
    assert.deepEqual(again.locales["en-US"].words, stored.locales["en-US"].words);
  } finally {
    backend.cleanup();
  }
});

test("a known bank word is not turned back to learning", async () => {
  const backend = passageBackend();
  try {
    writeLearner(backend.dataDirectory, { "en-US": { interests: [], workingLevel: 2, words: [{ word: "ferry", status: "known" }], passages: [] } });
    const input = payload({ text: enText(114, PLANNED_3), plannedWords: ["ferry", "harbor", "cargo"] });
    const result = backend.passage.gradeAnswer!(gradingContext(input, { choices: [0, 0, 2] })) as PassageResult;
    assert.equal(result.status, "ok");
    const stored = JSON.parse(fs.readFileSync(path.join(backend.dataDirectory, "learner.json"), "utf8"));
    assert.deepEqual(stored.locales["en-US"].words, [
      { word: "ferry", status: "known" },
      { word: "harbor", status: "learning" },
      { word: "cargo", status: "learning" },
    ]);
  } finally {
    backend.cleanup();
  }
});

test("validateAnswer rejects anything but 3 integers from 0 to 3", async () => {
  const backend = passageBackend();
  try {
    const input = payload({ text: enText(114, PLANNED_3), plannedWords: ["ferry", "harbor", "cargo"] });
    assert.deepEqual(backend.passage.validateAnswer!(answerContext(input, { choices: [0, 1, 2, 3] })), ["3 choices are required, got 4."]);
    assert.deepEqual(backend.passage.validateAnswer!(answerContext(input, { choices: [0, 1, 4] })), ["Each choice must be a whole number from 0 to 3."]);
    assert.deepEqual(backend.passage.validateAnswer!(answerContext(input, { choices: [0, 1, 1.5] })), ["Each choice must be a whole number from 0 to 3."]);
    assert.equal(backend.passage.validateAnswer!(answerContext(input, { choices: [0, 0, 2] })), undefined);
  } finally {
    backend.cleanup();
  }
});

test("an unwritable store gives the unavailable result", async () => {
  const backend = passageBackend();
  try {
    await setEnLevel(backend, 2);
    fs.rmSync(backend.dataDirectory, { recursive: true, force: true });
    fs.writeFileSync(backend.dataDirectory, "not a directory");
    const input = payload({ text: enText(114, PLANNED_3), plannedWords: ["ferry", "harbor", "cargo"] });
    const result = backend.passage.gradeAnswer!(gradingContext(input, { choices: [0, 0, 2] })) as PassageResult;
    assert.deepEqual(result, { status: "unavailable", reason: PASSAGE_RECORD_UNAVAILABLE });
  } finally {
    backend.cleanup();
  }
});

test("the teacher instructions and the teach tool are registered for passages", () => {
  const backend = passageBackend();
  try {
    assert.equal(backend.passage.teach?.toolName, "graded_passage");
    assert.match(backend.teacherInstructions, /learner_profile/);
    assert.match(backend.teacherInstructions, /graded_passage/);
    assert.match(backend.teacherInstructions, /correct the listed offenders and call it again/);
  } finally {
    backend.cleanup();
  }
});


test("English reports the complete accented unknown token and uses Unicode name boundaries", () => {
  const input = {
    locale: "en-US" as const, text: "café", plannedWords: [], names: [],
    known: new Set<string>(), lookup: () => ({ status: "no-entry" as const }), workingLevel: 2,
  };
  const result = checkPassage(input);
  assert.ok(!result.accepted && result.problems.includes('Coverage is 0%, needs 95%. Unknown tokens: "café".'));
  for (const text of ["éAna", "Anaé"]) {
    const named = checkPassage({ ...input, text, names: ["Ana"] });
    assert.ok(!named.accepted && named.problems.includes('Declared name "Ana" does not appear in the text.'));
  }
});

test("the README defines bank status, working level comparisons, and package licence scope", () => {
  const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.ok(readme.includes("each banked word"));
  assert.ok(readme.includes("below means strictly less than"));
  assert.ok(readme.includes("band-1 `water`"));
  assert.ok(readme.includes("The ISC notice below applies to the pinned published package"));
});
