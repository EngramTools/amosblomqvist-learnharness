import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { parseHTML } from "linkedom";
import type {
  JsonValue,
  PluginBackendContext,
  PluginFrontendContext,
  PluginInstructions,
  PluginQuestionAnswerState,
  PluginQuestionAnswerValidationContext,
  PluginQuestionEditorProps,
  PluginQuestionGradingContext,
  PluginQuestionMountContext,
  PluginQuestionRenderer,
  PluginQuestionTypeDefinition,
  PluginQuestionValidationContext,
} from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { activate as activateFrontend } from "../src/main.ts";
import { placementCandidates, placementItems, type PlacementItem } from "../src/placement-items.ts";
import {
  PLACEMENT_ITEM_COUNT,
  PLACEMENT_RECORD_UNAVAILABLE,
  type PlacementAnswer,
  type PlacementPayload,
  type PlacementResult,
} from "../src/placement-contract.ts";
import { loadVocabulary, type LanguageVocabulary } from "../src/vocab-lookup.ts";
import { PLACEMENT_EN_VOCAB, PLACEMENT_ZH_GLOSSES, PLACEMENT_ZH_VOCAB, type EnVocabEntry } from "./fixtures/placement-vocab.ts";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });

type CoachLanguage = "en-US" | "zh-CN";
const BANDS: Record<CoachLanguage, number> = { "en-US": 4, "zh-CN": 6 };
const SEED = 20261210;
const ZH_PINYIN = new Map(PLACEMENT_ZH_VOCAB.map(([word, pinyin]) => [word, pinyin]));

/** The fixture tables the item invariants are checked against, independent of the implementation. */
function fixtureWords(language: CoachLanguage): Map<string, { band: number; glosses: string[] }> {
  const words = new Map<string, { band: number; glosses: string[] }>();
  if (language === "en-US") {
    for (const [headword, band, , glosses] of PLACEMENT_EN_VOCAB.entries) words.set(headword, { band, glosses });
    return words;
  }
  for (const [word, , band] of PLACEMENT_ZH_VOCAB) words.set(word, { band, glosses: PLACEMENT_ZH_GLOSSES[word] ?? [] });
  return words;
}

/** The headwords a band may serve: glossed, with a first gloss no other headword of the band shares. */
function bandCandidates(language: CoachLanguage, band: number): Set<string> {
  const glossed = [...fixtureWords(language)].filter(([, data]) => data.band === band && data.glosses[0] !== undefined);
  return new Set(glossed
    .filter(([, data]) => glossed.filter(([, other]) => other.glosses[0] === data.glosses[0]).length === 1)
    .map(([headword]) => headword.normalize("NFC")));
}

type VocabLayout = { languages?: CoachLanguage[]; enEntries?: EnVocabEntry[] };

/** The scratch plugin/data layout the production loaders read, over the committed fixture vocabulary. */
function placementFixture(layout: VocabLayout = {}): { directory: string; dataDirectory: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "placement-"));
  temporary.push(root);
  const directory = path.join(root, "plugin");
  const dataDirectory = path.join(root, "data");
  fs.mkdirSync(dataDirectory, { recursive: true });
  const languages = layout.languages ?? ["en-US", "zh-CN"];
  if (languages.length > 0) {
    const vocab = path.join(directory, "vocab");
    fs.mkdirSync(vocab, { recursive: true });
    if (languages.includes("en-US")) {
      fs.writeFileSync(path.join(vocab, "en-US.json"), JSON.stringify({ ...PLACEMENT_EN_VOCAB, entries: layout.enEntries ?? PLACEMENT_EN_VOCAB.entries }));
    }
    if (languages.includes("zh-CN")) {
      fs.writeFileSync(path.join(vocab, "zh-CN.json"), JSON.stringify(PLACEMENT_ZH_VOCAB));
      fs.writeFileSync(path.join(vocab, "zh-CN-glosses.json"), JSON.stringify(PLACEMENT_ZH_GLOSSES));
    }
  }
  return { directory, dataDirectory };
}

type CapturedBackend = {
  call: (name: string, input?: unknown) => Promise<unknown>;
  placement: PluginQuestionTypeDefinition;
  teacherInstructions: string;
  cleanup: () => void;
};

/** A backend activated exactly as backend.test.ts does, over the committed fixture vocabulary. */
function capturedBackend(directory: string, dataDirectory: string): CapturedBackend {
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  let placement: PluginQuestionTypeDefinition | undefined;
  const teacherInstructions: string[] = [];
  const cleanup = activateBackend({
    directory,
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType(value: PluginQuestionTypeDefinition) {
      if (value.id === "placement-check") placement = value;
      return () => { if (value.id === "placement-check") placement = undefined; };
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
  } as unknown as PluginBackendContext, {});
  const call = async (name: string, input?: unknown) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Missing handler ${name}`);
    return handler(input);
  };
  return {
    call,
    get placement() {
      if (!placement) throw new Error("The placement-check question type is not registered.");
      return placement;
    },
    teacherInstructions: teacherInstructions.join(" "),
    cleanup,
  };
}

type PlacementBackend = CapturedBackend & {
  directory: string;
  dataDirectory: string;
  /** The loader's view of the fixture, so tests regenerate items exactly as the backend does. */
  words: (language: CoachLanguage) => LanguageVocabulary;
};

function placementBackend(layout: VocabLayout = {}): PlacementBackend {
  const { directory, dataDirectory } = placementFixture(layout);
  return {
    ...capturedBackend(directory, dataDirectory),
    directory,
    dataDirectory,
    words: (language: CoachLanguage) => loadVocabulary(directory)[language],
  };
}

function validateContext(input: PlacementPayload): PluginQuestionValidationContext {
  return { chatId: "chat-1", variant: "teach", contractVersion: 1, input: { question: "Place the learner.", payload: input } };
}

function answerContext(input: PlacementPayload, answer: unknown): PluginQuestionAnswerValidationContext {
  return { ...validateContext(input), questionId: "question-1", answer: answer as PlacementAnswer };
}

function gradingContext(input: PlacementPayload, answer: PlacementAnswer): PluginQuestionGradingContext {
  return { ...answerContext(input, answer), signal: new AbortController().signal };
}

/** The choices that answer exactly `correct` of a band's 8 items; a wrong answer sits one option off. */
function bandChoices(items: PlacementItem[], correct: number): number[] {
  return items.map((item, index) => index < correct ? item.correct : (item.correct + 1) % 4);
}

/** A run whose bands score the given counts in order, over items regenerated from the seed. */
function runAnswer(backend: PlacementBackend, language: CoachLanguage, seed: number, scores: number[]): PlacementAnswer {
  return {
    seed,
    bands: scores.map((score, index) => ({ band: index + 1, chosen: bandChoices(placementItems(backend.words(language), language, index + 1, seed), score) })),
  };
}

/** The stored learner file shape the bank assertions read. */
type StoredLearner = { locales: Record<string, { workingLevel?: number; words: Array<{ word: string; status: string }> }> };

function readLearner(dataDirectory: string): StoredLearner {
  return JSON.parse(fs.readFileSync(path.join(dataDirectory, "learner.json"), "utf8")) as StoredLearner;
}

function assertItemInvariants(language: CoachLanguage, band: number, items: PlacementItem[]): void {
  const candidates = bandCandidates(language, band);
  const words = fixtureWords(language);
  assert.equal(items.length, PLACEMENT_ITEM_COUNT, `band ${band} serves 8 items`);
  assert.equal(new Set(items.map(item => item.headword)).size, PLACEMENT_ITEM_COUNT, "items are distinct headwords");
  for (const item of items) {
    const word = words.get(item.headword);
    assert.ok(word, `${item.headword} is a fixture word`);
    assert.ok(candidates.has(item.headword), `${item.headword} is a candidate of band ${band}`);
    assert.equal(item.options.length, 4);
    assert.equal(new Set(item.options).size, 4, "the 4 options are distinct");
    assert.equal(item.options[item.correct], word.glosses[0], "the correct option is the first gloss");
    const senses = new Set(word.glosses);
    for (const option of item.options) {
      if (option !== word.glosses[0]) assert.ok(!senses.has(option), `distractor "${option}" is no sense of ${item.headword}`);
    }
    if (language === "zh-CN") assert.equal(item.hint, ZH_PINYIN.get(item.headword), "zh-CN items carry the word list's pinyin");
    else assert.equal(item.hint, "", "en-US items carry no hint");
  }
}

test("the placement-check definition, teach tool and teacher instructions are registered", () => {
  const backend = placementBackend();
  try {
    assert.equal(backend.placement.id, "placement-check");
    assert.equal(backend.placement.contractVersion, 1);
    // The host publishes a question type's teach tool under its own name, so `placement_check` reaches the
    // teacher through the registered question type; a raw tool factory of the same name would collide with it.
    assert.equal(backend.placement.teach?.toolName, "placement_check");
    assert.match(backend.teacherInstructions, /placement_check/);
    assert.match(backend.teacherInstructions, /learner_profile shows no working level/);
    assert.match(backend.teacherInstructions, /asks to retake it/);
  } finally {
    backend.cleanup();
  }
});

test("placement-band serves 8 seeded meaning items for every band of both languages", async () => {
  const backend = placementBackend();
  try {
    for (const language of ["en-US", "zh-CN"] as const) {
      for (let band = 1; band <= BANDS[language]; band++) {
        const first = await backend.call("placement-band", { language, band, seed: SEED });
        const second = await backend.call("placement-band", { language, band, seed: SEED });
        const other = await backend.call("placement-band", { language, band, seed: SEED + 1 });
        assertItemInvariants(language, band, itemsOf(first));
        assert.deepEqual(itemsOf(second), itemsOf(first), "the same seed gives identical output");
        assert.notDeepEqual(itemsOf(other), itemsOf(first), "another seed gives different output");
      }
    }
  } finally {
    backend.cleanup();
  }
});

test("a band with more than 11 candidates does not give every item the same three distractors", async () => {
  const backend = placementBackend();
  try {
    for (const language of ["en-US", "zh-CN"] as const) {
      for (let band = 1; band <= BANDS[language]; band++) {
        const items = itemsOf(await backend.call("placement-band", { language, band, seed: SEED }));
        const distractors = items.map(item => item.options.filter((_, index) => index !== item.correct).sort().join("|"));
        for (const item of items) {
          assert.equal(item.options.length, 4, `band ${band} offers four options`);
          assert.equal(new Set(item.options).size, 4, "the four options are distinct");
          assert.equal(item.options.filter((_, index) => index !== item.correct).length, 3, "every item carries three distractors");
        }
        // With 11 candidates only 3 words are left over, so every item has to offer the same three.
        if (bandCandidates(language, band).size > PLACEMENT_ITEM_COUNT + 3) {
          assert.ok(new Set(distractors).size > 1, `band ${band} does not answer every item with the same three distractors`);
        }
      }
    }
  } finally {
    backend.cleanup();
  }
});

test("a fixed seed pins a band's headwords and options", async () => {
  const backend = placementBackend();
  try {
    // Worked out from the rule: sorted English band 2, shuffled under SEED, reads cheap weekend fruit all clothes
    // chair hospital weather | bread bank milk station. The four after the | are read by one wrapping cursor
    // (面包 银行 牛奶, 车站 面包 银行, ...) and each item's options are then shuffled by the same generator.
    const items = itemsOf(await backend.call("placement-band", { language: "en-US", band: 2, seed: SEED }));
    assert.deepEqual(items.map(item => [item.headword, item.options, item.correct]), [
      ["cheap", ["牛奶", "面包", "便宜", "银行"], 2],
      ["weekend", ["车站", "周末", "银行", "面包"], 1],
      ["fruit", ["车站", "面包", "牛奶", "水果"], 3],
      ["all", ["牛奶", "全部", "车站", "银行"], 1],
      ["clothes", ["衣服", "牛奶", "面包", "银行"], 0],
      ["chair", ["面包", "车站", "银行", "椅子"], 3],
      ["hospital", ["面包", "医院", "牛奶", "车站"], 1],
      ["weather", ["银行", "天气", "车站", "牛奶"], 1],
    ]);
  } finally {
    backend.cleanup();
  }
});

/** A band of 11 words whose senses overlap: the first eight also carry "eleven", the last word's first gloss. */
const OVERLAPPING_BAND: EnVocabEntry[] = [
  ["alpha", 1, "", ["one", "eleven"]],
  ["bravo", 1, "", ["two", "eleven"]],
  ["charlie", 1, "", ["three", "eleven"]],
  ["delta", 1, "", ["four", "eleven"]],
  ["echo", 1, "", ["five", "eleven"]],
  ["foxtrot", 1, "", ["six", "eleven"]],
  ["golf", 1, "", ["seven", "eleven"]],
  ["hotel", 1, "", ["eight", "eleven"]],
  ["india", 1, "", ["nine"]],
  ["juliet", 1, "", ["ten"]],
  ["kilo", 1, "", ["eleven"]],
];

test("an item whose senses cover a leftover gloss fills from the other items in item order", async () => {
  const thin = placementBackend({ enEntries: OVERLAPPING_BAND });
  try {
    assert.equal(placementCandidates(thin.words("en-US"), "en-US", 1).length, 11, "the band holds the 11 words a band needs");
    const items = itemsOf(await thin.call("placement-band", { language: "en-US", band: 1, seed: 0 }));
    assert.equal(items.length, PLACEMENT_ITEM_COUNT);
    const entries = new Map(OVERLAPPING_BAND.map(([headword, , , glosses]) => [headword, glosses]));
    const served = items.map(item => item.headword);
    const leftover = OVERLAPPING_BAND.filter(([headword]) => !served.includes(headword)).map(([, , , glosses]) => glosses[0]!);
    assert.ok(leftover.includes("eleven"), "the seed leaves the shared sense among the three leftover words");
    let filled = 0;
    for (const item of items) {
      const senses = new Set(entries.get(item.headword));
      const usable = leftover.filter(gloss => !senses.has(gloss));
      if (usable.length < 3) filled++;
      const others = served.map(headword => entries.get(headword)![0]!).filter(gloss => !senses.has(gloss));
      const expected = [...usable, ...others.slice(0, 3 - usable.length)];
      assert.deepEqual(item.options.filter((_, index) => index !== item.correct).sort(), expected.sort(), item.headword);
    }
    assert.ok(filled > 0, "at least one item needed the fallback");
  } finally {
    thin.cleanup();
  }
});

/** The handler's reply, narrowed once: `{ items: [...] }`. */
function itemsOf(reply: unknown): PlacementItem[] {
  assert.ok(typeof reply === "object" && reply !== null && Array.isArray((reply as { items?: unknown }).items), "the handler replies with items");
  return (reply as { items: PlacementItem[] }).items;
}

test("a duplicate first gloss never appears, an unglossed headword is never served, and zh-CN band 7 stays out", async () => {
  const backend = placementBackend();
  try {
    const served = { "en-US": new Set<string>(), "zh-CN": new Set<string>() };
    for (const language of ["en-US", "zh-CN"] as const) {
      for (let seed = 0; seed < 6; seed++) {
        for (let band = 1; band <= BANDS[language]; band++) {
          for (const item of itemsOf(await backend.call("placement-band", { language, band, seed }))) served[language].add(item.headword);
        }
      }
    }
    assert.ok(!served["en-US"].has("happy") && !served["en-US"].has("joyful"), "a duplicate first gloss never appears");
    assert.ok(!served["en-US"].has("rain"), "an unglossed headword is never served");
    assert.ok(!served["zh-CN"].has("快乐") && !served["zh-CN"].has("高兴"), "a duplicate first gloss never appears");
    assert.ok(!served["zh-CN"].has("分钟"), "an unglossed headword is never served");
    assert.ok(!served["zh-CN"].has("阿姨") && !served["zh-CN"].has("瓶颈"), "HSK 7-9 is never used");
  } finally {
    backend.cleanup();
  }
});

test("placement-band rejects an unknown language, an out-of-range band and a bad seed", async () => {
  const backend = placementBackend();
  try {
    const rejects = async (input: unknown, problem: RegExp) => {
      await assert.rejects(() => backend.call("placement-band", input), problem);
    };
    await rejects({ language: "fr-FR", band: 1, seed: SEED }, /en-US or zh-CN/);
    await rejects({ language: "en-US", band: 0, seed: SEED }, /band must be 1 to 4/);
    await rejects({ language: "en-US", band: 5, seed: SEED }, /band must be 1 to 4/);
    await rejects({ language: "zh-CN", band: 7, seed: SEED }, /band must be 1 to 6/);
    await rejects({ language: "en-US", band: 1 }, /whole number from 0 to 4294967295/);
    await rejects({ language: "en-US", band: 1, seed: -1 }, /whole number from 0 to 4294967295/);
    await rejects({ language: "en-US", band: 1, seed: 1.5 }, /whole number from 0 to 4294967295/);
    await rejects({ language: "en-US", band: 1, seed: 4294967296 }, /whole number from 0 to 4294967295/);
    await rejects({ language: "en-US", band: 1, seed: "7" }, /whole number from 0 to 4294967295/);
  } finally {
    backend.cleanup();
  }
});

test("story 2: 8/8, 7/8 and 3/8 record working level 3 and bank exactly the 3 correct band-3 headwords", async () => {
  const backend = placementBackend();
  try {
    const input = { language: "en-US" } as PlacementPayload;
    const answer = runAnswer(backend, "en-US", SEED, [8, 7, 3]);
    assert.equal(backend.placement.validateAnswer!(answerContext(input, answer)), undefined);
    const result = backend.placement.gradeAnswer!(gradingContext(input, answer)) as PlacementResult;
    assert.deepEqual(result, {
      status: "ok",
      version: 1,
      workingLevel: 3,
      bands: [{ band: 1, correct: 8, total: 8 }, { band: 2, correct: 7, total: 8 }, { band: 3, correct: 3, total: 8 }],
      knownAdded: 3,
    });
    const band3 = placementItems(backend.words("en-US"), "en-US", 3, SEED);
    const expectedHeadwords = band3.filter((item, index) => answer.bands[2]!.chosen[index] === item.correct).map(item => item.headword);
    assert.equal(expectedHeadwords.length, 3);
    const stored = readLearner(backend.dataDirectory);
    assert.equal(stored.locales["en-US"]?.workingLevel, 3);
    const known = stored.locales["en-US"]?.words.filter(word => word.status === "known").map(word => word.word) ?? [];
    assert.deepEqual(known, expectedHeadwords, "the new known words are exactly the correct band-3 headwords");
    const profile = await backend.call("get-learner-profile", { locale: "en-US" }) as { workingLevel: number | null };
    assert.equal(profile.workingLevel, 3);
  } finally {
    backend.cleanup();
  }
});

test("story 2: a retake replaces the level and a banked learning word answered correctly stays learning", () => {
  const backend = placementBackend();
  try {
    const first = runAnswer(backend, "en-US", SEED, [8, 7, 3]);
    backend.placement.gradeAnswer!(gradingContext({ language: "en-US" }, first));
    // The retake ends at band 2; a band-2 word the learner is already learning is answered correctly.
    const retakeSeed = SEED + 5;
    const band2 = placementItems(backend.words("en-US"), "en-US", 2, retakeSeed);
    const learning = band2[0]!.headword;
    const retake = runAnswer(backend, "en-US", retakeSeed, [8, 5]);
    retake.bands[1]!.chosen[band2.findIndex(item => item.headword === learning)] = band2[0]!.correct;
    fs.writeFileSync(path.join(backend.dataDirectory, "learner.json"), `${JSON.stringify({
      version: 1,
      locales: { "en-US": { workingLevel: 3, words: [{ word: learning, status: "learning" }], passages: [] } },
    })}\n`);
    const result = backend.placement.gradeAnswer!(gradingContext({ language: "en-US" }, retake)) as PlacementResult;
    assert.equal(result.status, "ok");
    assert.equal(result.workingLevel, 2, "a retake replaces the level");
    const stored = readLearner(backend.dataDirectory);
    assert.equal(stored.locales["en-US"]?.workingLevel, 2);
    assert.equal(stored.locales["en-US"]?.words.find(word => word.word === learning)?.status, "learning", "a banked learning word is never changed");
  } finally {
    backend.cleanup();
  }
});

test("story 2: a run that passes every band gives the top band", () => {
  const backend = placementBackend();
  try {
    const answer = runAnswer(backend, "zh-CN", SEED, [8, 8, 8, 8, 8, 8]);
    assert.equal(backend.placement.validateAnswer!(answerContext({ language: "zh-CN" }, answer)), undefined);
    const result = backend.placement.gradeAnswer!(gradingContext({ language: "zh-CN" }, answer)) as PlacementResult;
    assert.equal(result.status, "ok");
    assert.equal(result.workingLevel, 6);
    assert.deepEqual(result.bands[5], { band: 6, correct: 8, total: 8 });
    assert.equal(result.knownAdded, 8, "the top band's correct items are banked");
  } finally {
    backend.cleanup();
  }
});

test("validateAnswer rejects broken runs and choices, each naming the problem", () => {
  const backend = placementBackend();
  try {
    const input = { language: "en-US" } as PlacementPayload;
    const rejected = (answer: unknown, problem: RegExp) => {
      const problems = backend.placement.validateAnswer!(answerContext(input, answer));
      assert.ok(problems, `expected a rejection: ${JSON.stringify(answer)}`);
      assert.ok(problems.some(line => problem.test(line)), `expected ${problem} in ${JSON.stringify(problems)}`);
    };
    const enRun = (scores: number[]) => runAnswer(backend, "en-US", SEED, scores).bands;
    const skipTwo = enRun([8, 8, 3]);
    rejected({ seed: SEED, bands: [skipTwo[0]!, skipTwo[2]!] }, /without gaps: expected band 2, got band 3/);
    const seven = enRun([8])[0]!;
    rejected({ seed: SEED, bands: [{ band: 1, chosen: seven.chosen.slice(0, 7) }] }, /Band 1 needs 8 choices, got 7/);
    for (const choice of [4, 1.5]) {
      const chosen = [...seven.chosen];
      chosen[0] = choice;
      rejected({ seed: SEED, bands: [{ band: 1, chosen }] }, /whole number from 0 to 3/);
    }
    rejected({ seed: SEED, bands: enRun([8, 5, 3]) }, /Band 2 scored 5 of 8, so the run must end there/);
    rejected({ seed: SEED, bands: enRun([8, 7]) }, /Band 2 passed with 7 of 8, so band 3 must follow/);
    rejected({ seed: 4294967296, bands: enRun([3]) }, /whole number from 0 to 4294967295/);
  } finally {
    backend.cleanup();
  }
});

test("validateAnswer names an out-of-range band instead of blaming the word data", () => {
  const backend = placementBackend();
  try {
    const input = { language: "en-US" } as PlacementPayload;
    const chosen = runAnswer(backend, "en-US", SEED, [8]).bands[0]!.chosen;
    const problems = backend.placement.validateAnswer!(answerContext(input, { seed: SEED, bands: [{ band: 5, chosen }] }));
    assert.ok(problems, "a band outside the language's bands is rejected");
    assert.match(problems.join(" "), /Band 5/, "the problem names the band");
    assert.doesNotMatch(problems.join(" "), /word data/, "the word data is not blamed for an invalid band");
  } finally {
    backend.cleanup();
  }
});

test("validateAnswer rejects more bands than the language has, quickly", () => {
  const backend = placementBackend();
  try {
    const input = { language: "en-US" } as PlacementPayload;
    const chosen = runAnswer(backend, "en-US", SEED, [8]).bands[0]!.chosen;
    const started = Date.now();
    const problems = backend.placement.validateAnswer!(answerContext(input, { seed: SEED, bands: Array.from({ length: 10000 }, () => ({ band: 1, chosen })) }));
    assert.match((problems ?? []).join(" "), /at most 4 bands/);
    assert.ok(Date.now() - started < 1000, "rejected before any band is regenerated");
  } finally {
    backend.cleanup();
  }
});

test("headwords sharing a first gloss are all dropped from the candidates", () => {
  const backend = placementBackend();
  try {
    const heads = placementCandidates(backend.words("en-US"), "en-US", 1).map(candidate => candidate.headword);
    assert.ok(!heads.includes("happy") && !heads.includes("joyful"), "neither keeps the shared gloss");
    assert.equal(heads.length, 11);
  } finally {
    backend.cleanup();
  }
});

test("validateQuestion rejects a thin band and a language without word data", () => {
  const thin = placementBackend({
    enEntries: PLACEMENT_EN_VOCAB.entries.filter(([headword]) => !["milk", "cheap"].includes(headword)),
  });
  try {
    const problems = thin.placement.validateQuestion!(validateContext({ language: "en-US" }));
    assert.ok(problems, "a band with 10 candidates is rejected");
    assert.match(problems.join(" "), /Band 2 has 10 placeable words; 11 are needed/);
  } finally {
    thin.cleanup();
  }
  const englishOnly = placementBackend({ languages: ["en-US"] });
  try {
    assert.equal(englishOnly.placement.validateQuestion!(validateContext({ language: "en-US" })), undefined);
    assert.deepEqual(englishOnly.placement.validateQuestion!(validateContext({ language: "zh-CN" })), ["The word data is unavailable."]);
  } finally {
    englishOnly.cleanup();
  }
});

test("an unwritable learner file grades unavailable and leaves the file's bytes unchanged", async t => {
  const backend = placementBackend();
  const original = fs.writeFileSync.bind(fs);
  const file = path.join(backend.dataDirectory, "learner.json");
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, locales: {} })}\n`);
  const bytesBefore = fs.readFileSync(file, "utf8");
  const mocked = t.mock.method(fs, "writeFileSync", ((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options: fs.WriteFileOptions) => {
    if (String(target).includes("learner.json-") && String(target).endsWith(".tmp")) throw new Error("EACCES: permission denied");
    return original(target, data, options);
  }) as typeof fs.writeFileSync);
  try {
    const answer = runAnswer(backend, "en-US", SEED, [8, 7, 3]);
    const result = backend.placement.gradeAnswer!(gradingContext({ language: "en-US" }, answer)) as PlacementResult;
    assert.deepEqual(result, { status: "unavailable", reason: PLACEMENT_RECORD_UNAVAILABLE });
    assert.equal(fs.readFileSync(file, "utf8"), bytesBefore, "the file is unchanged");
  } finally {
    mocked.mock.restore();
    backend.cleanup();
  }
});

/** Polls until the condition holds, so a busy host only slows the test down; fails after a bounded wait. */
async function waitFor(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 5);
    await tick.promise;
  }
}

type PlacementRenderer = PluginQuestionRenderer<PlacementPayload, PlacementAnswer>;

type FrontendFixture = {
  document: Document;
  renderer: PlacementRenderer;
  placement: PluginQuestionTypeDefinition;
  call: (name: string, input?: unknown) => Promise<unknown>;
  /** Every `placement-band` request the frontend made. */
  bandCalls: Array<Record<string, unknown>>;
  /** Make the next `placement-band` request the frontend sends reject, once. */
  failNextBandCall: () => void;
  dataDirectory: string;
  cleanup: () => void;
};

/** The real backend and the real frontend entry activated side by side over the committed fixture vocabulary. */
function frontendFixture(): FrontendFixture {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const { directory, dataDirectory } = placementFixture();
  const backend = capturedBackend(directory, dataDirectory);
  const bandCalls: Array<Record<string, unknown>> = [];
  let failBandCall = false;

  let renderer: PlacementRenderer | undefined;
  const frontendCleanup = activateFrontend({
    call: async (name: string, input?: unknown) => {
      if (name === "placement-band" && typeof input === "object" && input !== null) bandCalls.push(input as Record<string, unknown>);
      if (name === "placement-band" && failBandCall) {
        failBandCall = false;
        throw new Error("placement-band unavailable");
      }
      return backend.call(name, input);
    },
    ui: {
      mountMarkdown(element: HTMLElement, content: { text: string }) {
        element.textContent = content.text;
        return { update() {}, dispose() {} };
      },
    },
    onNotification() {
      return () => {};
    },
    registerQuestionRenderer(value: PlacementRenderer) {
      if (value.id === "placement-check") renderer = value;
      return () => { if (value.id === "placement-check") renderer = undefined; };
    },
    registerProblemRenderer() {
      return () => {};
    },
    registerSettings() {
      return () => {};
    },
    registerAction() {
      return () => {};
    },
    placeAction() {
      return () => {};
    },
    registerView() {
      return () => {};
    },
  } as unknown as PluginFrontendContext);

  return {
    document,
    get renderer() {
      if (!renderer) throw new Error("The placement-check renderer is not registered.");
      return renderer;
    },
    get placement() {
      return backend.placement;
    },
    call: backend.call,
    bandCalls,
    failNextBandCall() {
      failBandCall = true;
    },
    dataDirectory,
    cleanup() {
      frontendCleanup();
      backend.cleanup();
    },
  };
}

function mountContext(signal: AbortSignal, input: PlacementPayload): PluginQuestionMountContext<PlacementPayload> {
  return {
    input: { question: "Place the learner.", type: "check", nodeId: "node-1", payload: input },
    chatId: "chat-1",
    questionId: "question-1",
    contractVersion: 1,
    variant: "teach",
    signal,
  };
}

function editorProps(signal: AbortSignal, input: PlacementPayload, onChange: PluginQuestionEditorProps<PlacementPayload>["onChange"]): PluginQuestionEditorProps<PlacementPayload> {
  return { ...mountContext(signal, input), active: true, answer: { status: "empty" }, onChange };
}

function itemRadios(container: HTMLElement, itemIndex: number): HTMLInputElement[] {
  const item = container.querySelectorAll(".lh-coach-placement__item")[itemIndex];
  return item ? [...item.querySelectorAll<HTMLInputElement>('input[type="radio"]')] : [];
}

function choose(container: HTMLElement, document: Document, itemIndex: number, optionIndex: number): void {
  const radio = itemRadios(container, itemIndex)[optionIndex];
  assert.ok(radio, `missing option ${optionIndex} of item ${itemIndex}`);
  radio.checked = true;
  radio.dispatchEvent(new document.defaultView!.Event("change"));
}

test("the placement view runs band by band under one seed and never trusts its client tally", async () => {
  const f = frontendFixture();
  const controller = new AbortController();
  const input = { language: "en-US" } as PlacementPayload;
  try {
    const editorContainer = f.document.createElement("div");
    f.document.body.append(editorContainer);
    const published: { value?: PluginQuestionAnswerState } = {};
    f.renderer.mountAnswerEditor!(editorContainer, editorProps(controller.signal, input, value => { published.value = value; }));
    await waitFor(() => editorContainer.querySelectorAll(".lh-coach-placement__item").length === PLACEMENT_ITEM_COUNT, "band 1 to render");
    assert.match(editorContainer.textContent ?? "", /Band 1/);

    // The seed reaches the draft with the first choice; the items are then read through the same handler.
    choose(editorContainer, f.document, 0, 0);
    const first = published.value!;
    assert.equal(first.status, "unready");
    const draft = first.value as PlacementAnswer;
    const seed = draft.seed;
    const band1 = itemsOf(await f.call("placement-band", { language: "en-US", band: 1, seed }));
    let tally = band1[0]!.correct === 0 ? 1 : 0;
    for (let index = 1; index < band1.length; index++) {
      const wanted = tally < 6 ? band1[index]!.correct : (band1[index]!.correct + 1) % 4;
      if (tally < 6 && wanted === band1[index]!.correct) tally += 1;
      choose(editorContainer, f.document, index, wanted);
    }
    await waitFor(() => (editorContainer.textContent ?? "").includes("Band 2"), "the view to move on after a passing band");

    const band2 = itemsOf(await f.call("placement-band", { language: "en-US", band: 2, seed }));
    for (let index = 0; index < band2.length; index++) choose(editorContainer, f.document, index, band2[index]!.correct);
    await waitFor(() => (editorContainer.textContent ?? "").includes("Band 3"), "the view to move on after a passing band");

    const band3 = itemsOf(await f.call("placement-band", { language: "en-US", band: 3, seed }));
    for (let index = 0; index < band3.length; index++) {
      choose(editorContainer, f.document, index, index < 3 ? band3[index]!.correct : (band3[index]!.correct + 1) % 4);
    }
    await waitFor(() => (editorContainer.textContent ?? "").includes("finished"), "the view to stop after a band under 6");
    const final = published.value!;
    assert.equal(final.status, "ready", "the run's end publishes a ready answer");
    const answer = final.value as PlacementAnswer;
    assert.equal(answer.bands.length, 3);
    assert.ok(f.bandCalls.length >= 3);
    assert.ok(f.bandCalls.every(call => call.seed === seed && call.language === "en-US"), "every placement-band call carries the same seed");
    assert.equal(answer.seed, seed, "the answer carries the same seed");

    const graded = f.placement.gradeAnswer!(gradingContext(input, answer)) as PlacementResult;
    assert.deepEqual(graded, {
      status: "ok",
      version: 1,
      workingLevel: 3,
      bands: [{ band: 1, correct: 6, total: 8 }, { band: 2, correct: 8, total: 8 }, { band: 3, correct: 3, total: 8 }],
      knownAdded: 3,
    });
    assert.equal(f.placement.validateAnswer!(answerContext(input, answer)), undefined);

    // Tamper with the client tally: the choices and the seed are all the grade ever sees.
    editorContainer.querySelector(".lh-coach-placement")?.setAttribute("data-tally", "0");
    fs.rmSync(path.join(f.dataDirectory, "learner.json"), { force: true });
    assert.deepEqual(f.placement.gradeAnswer!(gradingContext(input, answer)) as PlacementResult, graded);

    const answeredContainer = f.document.createElement("div");
    f.document.body.append(answeredContainer);
    f.renderer.mountAnswered!(answeredContainer, {
      ...mountContext(controller.signal, input),
      answer,
      grading: { result: graded as unknown as JsonValue },
    });
    assert.match(answeredContainer.textContent ?? "", /Working level: 3/);
  } finally {
    controller.abort();
    f.cleanup();
  }
});

test("a completed band is frozen: a late change cannot alter the published answer", async () => {
  const f = frontendFixture();
  const controller = new AbortController();
  const input = { language: "en-US" } as PlacementPayload;
  try {
    const editorContainer = f.document.createElement("div");
    f.document.body.append(editorContainer);
    const published: { value?: PluginQuestionAnswerState } = {};
    f.renderer.mountAnswerEditor!(editorContainer, editorProps(controller.signal, input, value => { published.value = value; }));
    await waitFor(() => editorContainer.querySelectorAll(".lh-coach-placement__item").length === PLACEMENT_ITEM_COUNT, "band 1 to render");

    // The first choice publishes the run's seed; the band's other items are then answered.
    choose(editorContainer, f.document, 0, 1);
    const first = published.value!;
    assert.equal(first.status, "unready");
    const seed = (first.value as PlacementAnswer).seed;
    const band1 = itemsOf(await f.call("placement-band", { language: "en-US", band: 1, seed }));
    for (let index = 1; index < band1.length; index++) choose(editorContainer, f.document, index, band1[index]!.correct);
    const expected = [1, ...band1.slice(1).map(item => item.correct)];
    const completedState = published.value!;
    assert.equal(completedState.status, "unready");
    const completed = completedState.value as PlacementAnswer;
    assert.equal(completed.bands.length, 1, "the completed band is published");
    assert.deepEqual(completed.bands[0]!.chosen, expected);

    // A late click on the finished band must not reach the published answer.
    const late = itemRadios(editorContainer, 0)[0]!;
    assert.equal(late.disabled, true, "the completed band's radios are disabled");
    late.checked = true;
    late.dispatchEvent(new f.document.defaultView!.Event("change"));
    const after = published.value!;
    assert.equal(after.status, "unready");
    assert.deepEqual((after.value as PlacementAnswer).bands[0]!.chosen, expected, "the published answer is unchanged");
  } finally {
    controller.abort();
    f.cleanup();
  }
});


test("direct grading rejects forged runs without changing the learner file", () => {
  const backend = placementBackend();
  try {
    const file = path.join(backend.dataDirectory, "learner.json");
    const before = JSON.stringify({ version: 1, locales: {} });
    fs.writeFileSync(file, before);
    const passing = runAnswer(backend, "en-US", SEED, [8]);
    for (const answer of [passing, { ...passing, bands: [{ ...passing.bands[0]!, band: 5 }] },
      { ...passing, bands: [passing.bands[0]!, { ...passing.bands[0]!, band: 3 }] }]) {
      const result = backend.placement.gradeAnswer!(gradingContext({ language: "en-US" }, answer)) as PlacementResult;
      assert.equal(result.status, "unavailable");
      assert.equal(fs.readFileSync(file, "utf8"), before);
    }
  } finally { backend.cleanup(); }
});

test("mountAnswered degrades malformed stored placement results", () => {
  const f = frontendFixture();
  try {
    const malformed: JsonValue[] = [null, {}, { status: "ok" }, { status: "ok", bands: [null] }, { status: "unavailable", reason: 3 }];
    for (const result of malformed) {
      const container = f.document.createElement("div");
      assert.doesNotThrow(() => f.renderer.mountAnswered!(container, {
        ...mountContext(new AbortController().signal, { language: "en-US" }),
        answer: { seed: SEED, bands: [] }, grading: { result },
      }));
      assert.match(container.textContent ?? "", /unavailable/i);
    }
  } finally { f.cleanup(); }
});

test("large-band capacity validation avoids rebuilding every distractor pool", () => {
  const entries: EnVocabEntry[] = Array.from({ length: 1800 }, (_, i) => [`word${i}`, 1, "", [`gloss${i}`]]);
  const backend = placementBackend({ enEntries: [...entries, ...PLACEMENT_EN_VOCAB.entries.filter(([, band]) => band !== 1)] });
  try {
    const start = performance.now();
    assert.equal(backend.placement.validateQuestion!(validateContext({ language: "en-US" })), undefined);
    assert.ok(performance.now() - start < 500, "capacity validation completes within 500ms");
  } finally { backend.cleanup(); }
});

test("remount resumes partial and ready drafts and controlled updates", async () => {
  const f = frontendFixture();
  const signal = new AbortController().signal;
  const input = { language: "en-US" } as PlacementPayload;
  try {
    const first = itemsOf(await f.call("placement-band", { language: "en-US", band: 1, seed: SEED }));
    const second = itemsOf(await f.call("placement-band", { language: "en-US", band: 2, seed: SEED }));
    const partial = { seed: SEED, bands: [{ band: 1, chosen: bandChoices(first, 8) },
      { band: 2, chosen: [second[0]!.correct, ...Array(7).fill(null)] }] };
    const container = f.document.createElement("div");
    const published: { value: PluginQuestionAnswerState } = { value: { status: "empty" } };
    const props = editorProps(signal, input, value => { published.value = value; });
    const editor = await f.renderer.mountAnswerEditor!(container, { ...props, answer: { status: "unready", value: partial } });
    await waitFor(() => container.querySelectorAll("fieldset").length === 8, "restored band");
    assert.equal(f.bandCalls[0]!.seed, SEED);
    assert.equal(f.bandCalls[0]!.band, 2);
    assert.equal(itemRadios(container, 0)[second[0]!.correct]!.checked, true);
    for (let i = 1; i < 8; i++) choose(container, f.document, i, (second[i]!.correct + 1) % 4);
    assert.equal(published.value.status, "ready");
    const ready = published.value;
    published.value = { status: "empty" };
    editor.dispose();
    const remounted = await f.renderer.mountAnswerEditor!(container, { ...props, answer: ready });
    await waitFor(() => (container.textContent ?? "").includes("finished"), "restored ready draft");
    assert.equal(published.value.status, "ready");
    remounted.update({ ...props, answer: { status: "unready", value: partial } });
    await waitFor(() => container.querySelectorAll("fieldset").length === 8, "updated partial draft");
    assert.equal(itemRadios(container, 0)[second[0]!.correct]!.checked, true);
    remounted.dispose();
  } finally { f.cleanup(); }
});

test("a published answer is a copy: a later band does not change an earlier published value", async () => {
  const f = frontendFixture();
  const controller = new AbortController();
  const input = { language: "en-US" } as PlacementPayload;
  try {
    const container = f.document.createElement("div");
    f.document.body.append(container);
    const published: PluginQuestionAnswerState[] = [];
    f.renderer.mountAnswerEditor!(container, editorProps(controller.signal, input, value => { published.push(value); }));
    await waitFor(() => container.querySelectorAll(".lh-coach-placement__item").length === PLACEMENT_ITEM_COUNT, "band 1 to render");
    choose(container, f.document, 0, 0);
    const seed = ((published.at(-1) as { value: unknown }).value as PlacementAnswer).seed;
    const band1 = itemsOf(await f.call("placement-band", { language: "en-US", band: 1, seed }));
    for (let index = 1; index < band1.length; index++) choose(container, f.document, index, band1[index]!.correct);
    await waitFor(() => (container.textContent ?? "").includes("Band 2"), "band 2 to render");
    const earlier = (published.at(-1) as { value: unknown }).value as PlacementAnswer;
    assert.equal(earlier.bands.length, 1);
    const band2 = itemsOf(await f.call("placement-band", { language: "en-US", band: 2, seed }));
    for (let index = 0; index < band2.length; index++) choose(container, f.document, index, band2[index]!.correct);
    await waitFor(() => (container.textContent ?? "").includes("Band 3"), "band 3 to render");
    assert.equal(earlier.bands.length, 1, "the value published before band 2 completed is unchanged");
  } finally {
    controller.abort();
    f.cleanup();
  }
});

test("a failed placement-band call offers a retry that loads the same band under the same seed", async () => {
  const f = frontendFixture();
  const controller = new AbortController();
  const input = { language: "en-US" } as PlacementPayload;
  try {
    f.failNextBandCall();
    const container = f.document.createElement("div");
    f.document.body.append(container);
    f.renderer.mountAnswerEditor!(container, editorProps(controller.signal, input, () => {}));
    await waitFor(() => container.querySelector(".lh-coach-placement__retry") !== null, "the retry control");
    assert.equal(container.querySelectorAll(".lh-coach-placement__item").length, 0);
    container.querySelector<HTMLButtonElement>(".lh-coach-placement__retry")!.click();
    await waitFor(() => container.querySelectorAll(".lh-coach-placement__item").length === PLACEMENT_ITEM_COUNT, "band 1 after retry");
    assert.equal(f.bandCalls.length, 2);
    assert.deepEqual(f.bandCalls[1], f.bandCalls[0], "the retry asks for the same band and seed");
  } finally {
    controller.abort();
    f.cleanup();
  }
});

test("the Try again button is disabled by its first click", async () => {
  const f = frontendFixture();
  const controller = new AbortController();
  try {
    f.failNextBandCall();
    const container = f.document.createElement("div");
    f.document.body.append(container);
    f.renderer.mountAnswerEditor!(container, editorProps(controller.signal, { language: "en-US" }, () => {}));
    await waitFor(() => container.querySelector(".lh-coach-placement__retry") !== null, "the retry control");
    const retry = container.querySelector<HTMLButtonElement>(".lh-coach-placement__retry")!;
    assert.equal(retry.disabled, false);
    retry.click();
    assert.equal(retry.disabled, true, "a second click cannot start a second load");
  } finally {
    controller.abort();
    f.cleanup();
  }
});

test("validateQuestion accepts a band of exactly 11 candidates after the duplicate-gloss rule", () => {
  // "milky" shares "milk"'s first gloss, so both drop out of the 12 and 11 remain.
  const entries: EnVocabEntry[] = [...PLACEMENT_EN_VOCAB.entries, ["milky", 2, "", ["牛奶"]]];
  const backend = placementBackend({ enEntries: entries });
  try {
    assert.equal(placementCandidates(backend.words("en-US"), "en-US", 2).length, 11);
    assert.equal(backend.placement.validateQuestion!(validateContext({ language: "en-US" })), undefined);
  } finally {
    backend.cleanup();
  }
});
