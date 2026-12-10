import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Rating } from "ts-fsrs";
import type { AssessmentResult } from "../src/judge-types.ts";
import type { ReadAloudResult } from "../src/read-aloud-contract.ts";
import { ratingForScore, type Grade } from "../src/review-schedule.ts";
import { ReviewStore } from "../src/review-store.ts";
import { spokenReviewInstructions } from "../src/spoken-review-contract.ts";
import { weakObservations } from "../src/weak-sounds.ts";
import {
  backendFixture,
  englishDrill,
  longPassageDrill,
  mandarinDrill,
  MINUTE,
  reviewOf,
  START,
  tempDirectory,
  TWO_DAYS,
  twoWeakDrills,
  validationOf,
} from "./support/spoken-review-fixture.ts";

test("a zh-CN Azure response in the documented SAPI shape creates Mandarin weak items", async () => {
  let now = START;
  // Azure documents syllable groups for en-US only; zh-CN syllables arrive as SAPI phonemes ("ni 3").
  const body = {
    RecognitionStatus: "Success",
    NBest: [{
      AccuracyScore: 55, FluencyScore: 80, CompletenessScore: 100,
      Words: [{
        Word: "你好",
        AccuracyScore: 55,
        Phonemes: [
          { Phoneme: "ni 3", AccuracyScore: 20 },
          { Phoneme: "hao 3", AccuracyScore: 90 },
        ],
      }],
    }],
  };
  const backend = backendFixture({ now: () => now, assessment: () => mandarinDrill(20), azureBody: () => body });
  await twoWeakDrills(backend, { text: "你好", language: "zh-CN" }, START, value => { now = value; });
  await backend.call("save-settings", { targetLanguage: "zh-CN" });
  now = START + 2 * MINUTE;
  assert.deepEqual((await backend.dueItems()).map(item => [item.kind, item.sound, item.text]), [["syllable", "nǐ", "你好"]]);
  backend.cleanup();
});

test("an unspaced passage over the text bound keeps the weak character as the review text and stays reviewable", async () => {
  let now = START;
  let assessment = longPassageDrill(20);
  const backend = backendFixture({ now: () => now, assessment: () => assessment });
  await twoWeakDrills(backend, { text: `${"你".repeat(100)}好`, language: "zh-CN" }, START, value => { now = value; });
  await backend.call("save-settings", { targetLanguage: "zh-CN" });
  now = START + TWO_DAYS;
  const [item] = await backend.dueItems();
  assert.deepEqual(item && [item.sound, item.text], ["hǎo", "好"], "the stored example is the character carrying the weak syllable");

  assessment = { status: "ok", words: [{ word: "好", score: 90, syllables: [{ syllable: "hao3", pinyin: "hǎo", score: 90 }] }], scores: { accuracy: 90, fluency: 80, completeness: 100 } };
  const reviewed = await reviewOf(backend, { language: "zh-CN", kind: "syllable", sound: "hǎo", text: "好" });
  assert.equal(reviewed.review.rating, "Easy");
  assert.ok(reviewed.review.due && reviewed.review.due > now);
  backend.cleanup();
});

test("a weak sound that cannot be located in an over-long token is not stored", () => {
  const word = `a${"你".repeat(100)}`;
  const result: ReadAloudResult = {
    status: "ok",
    version: 1,
    words: [{ word, score: 50, syllables: [{ syllable: "ni3", pinyin: "nǐ", score: 20 }] }],
  };
  assert.deepEqual(weakObservations("zh-CN", result), []);
});

for (const [label, content] of [
  ["empty", ""],
  ["truncated", '{"version":1,"entries":[{"id":'],
  ["a newer version", '{"version":2,"entries":[]}'],
] as const) {
  test(`an unreadable review store (${label}) disables only spoken review`, async () => {
    const directory = tempDirectory();
    fs.writeFileSync(path.join(directory, "review-items.json"), content);
    let now = START;
    const backend = backendFixture({ directory, now: () => now, assessment: () => englishDrill(20) });
    assert.ok(await backend.call("get-settings"), "settings still register");
    assert.ok(await backend.call("get-lesson-pairs", { language: "en-US", contrast: "l-r" }), "the lesson pairs handle still registers");
    assert.ok(backend.question.gradeAnswer, "read-aloud still registers");
    assert.equal(backend.problem, undefined);
    const practiceTools = backend.tools?.create({ chatId: "fixture", agent: "practice" }) ?? [];
    assert.equal(practiceTools.some(tool => tool.name === "spoken_review_queue"), false);
    const graded = await backend.grade({ text: "think", language: "en-US" }, "question-1") as { status: string };
    assert.equal(graded.status, "ok");
    now = START + MINUTE;
    await backend.grade({ text: "think", language: "en-US" }, "question-2");
    assert.equal(fs.readFileSync(path.join(directory, "review-items.json"), "utf8"), content, "the unreadable file is left as it was");
    backend.cleanup();
  });
}

test("a review-store write error does not fail a graded drill", async () => {
  const directory = tempDirectory();
  const backend = backendFixture({ directory, now: () => START, assessment: () => englishDrill(20) });
  // Replace the plugin data directory with a file so the ledger write fails after a successful assessment.
  fs.rmSync(directory, { recursive: true, force: true });
  fs.writeFileSync(directory, "not a directory");
  const graded = await backend.grade({ text: "think", language: "en-US" }, "question-1") as { status: string };
  assert.equal(graded.status, "ok", "a failed ledger write keeps the grade");
  backend.cleanup();
  fs.rmSync(directory, { force: true });
});

test("the spoken-review registrations target practice and are removed on dispose", async () => {
  const backend = backendFixture({ now: () => START, assessment: () => englishDrill(20) });
  assert.deepEqual(backend.tools?.agents, ["practice"], "the queue tool reaches the practice agent only");
  assert.deepEqual(backend.tools?.create({ chatId: "c", agent: "practice" }).map(tool => tool.name), ["spoken_review_queue"]);
  assert.ok(backend.instructions.some(entry => entry.agents.length === 1 && entry.agents[0] === "practice" && entry.text === spokenReviewInstructions));

  backend.cleanup();
  assert.equal(backend.problem, undefined, "dispose unregisters the problem type");
  assert.equal(backend.tools, undefined, "dispose unregisters the tools");
  assert.equal(backend.question, undefined, "dispose unregisters the question type");
  assert.deepEqual(backend.instructions, [], "dispose unregisters the instructions");
  await assert.rejects(backend.call("get-settings"), /Missing handler/);
});

test("a spoken review is rejected until it is due, and a resubmitted clip is not rated twice", async () => {
  let now = START;
  let thetaScore = 20;
  const backend = backendFixture({ now: () => now, assessment: () => englishDrill(thetaScore) });
  await twoWeakDrills(backend, { text: "think", language: "en-US" }, START, value => { now = value; });
  const payload = { language: "en-US", kind: "phoneme", sound: "θ", text: "think" };
  assert.deepEqual(validationOf(backend, payload), ["That spoken review is not due yet."]);

  now = START + TWO_DAYS;
  assert.equal(validationOf(backend, payload), undefined);
  thetaScore = 90;
  const first = await reviewOf(backend, payload);
  assert.equal(first.review.rating, "Easy");
  const resubmitted = await reviewOf(backend, payload);
  assert.equal(resubmitted.review.rating, null, "the same drill is graded again but not re-rated");
  assert.equal(resubmitted.review.score, 90);
  assert.equal(resubmitted.review.due, first.review.due, "the schedule is unchanged by the resubmission");
  backend.cleanup();
});

test("a decomposed (NFD) syllable from the model addresses the stored item", async () => {
  let now = START;
  const backend = backendFixture({ now: () => now, assessment: () => mandarinDrill(20) });
  await twoWeakDrills(backend, { text: "你好", language: "zh-CN" }, START, value => { now = value; });
  now = START + TWO_DAYS;
  const payload = { language: "zh-CN", kind: "syllable", sound: "ni\u030c".normalize("NFD"), text: "你好" };
  assert.notEqual(payload.sound, "nǐ");
  assert.equal(validationOf(backend, payload), undefined);
  const reviewed = await reviewOf(backend, payload);
  assert.equal(reviewed.review.rating, "Again");
  backend.cleanup();
});

test("review ratings split at the weakness and easy thresholds", () => {
  assert.deepEqual([59.9, 60, 84.9, 85].map(score => ratingForScore(score)), [Rating.Again, Rating.Good, Rating.Good, Rating.Easy]);
});

test("a review item reloaded from disk before every rating schedules exactly as one kept in memory", () => {
  const weak = { language: "en-US" as const, kind: "phoneme" as const, sound: "θ", example: "think" };
  const create = (directory: string) => {
    const store = ReviewStore.load(directory);
    store.observe([weak], START);
    const [created] = store.observe([weak], START + MINUTE);
    assert.ok(created);
    return { store, created };
  };
  const kept = create(tempDirectory());
  const reloadedDirectory = tempDirectory();
  create(reloadedDirectory);
  let keptItem = kept.created;
  let now = keptItem.schedule.due;
  const ratings: Grade[] = [Rating.Good, Rating.Good, Rating.Good, Rating.Easy, Rating.Again, Rating.Good];
  for (const rating of ratings) {
    keptItem = kept.store.rate(keptItem, rating, now);
    const fresh = ReviewStore.load(reloadedDirectory);
    const item = fresh.find("en-US", "phoneme", "θ");
    assert.ok(item);
    assert.deepEqual(fresh.rate(item, rating, now).schedule, keptItem.schedule);
    now = keptItem.schedule.due;
  }
});

test("a Mandarin spoken review is judged by the judge for its own language", async () => {
  let now = START;
  const tonePerfectCalls: string[] = [];
  const backend = backendFixture({
    now: () => now,
    assessment: () => mandarinDrill(20),
    tonePerfectFetch: async url => {
      tonePerfectCalls.push(String(url));
      return new Response("{}", { status: 200 });
    },
  });
  await twoWeakDrills(backend, { text: "你好", language: "zh-CN" }, START, value => { now = value; });
  now = START + TWO_DAYS;
  await backend.call("save-settings", { tonePerfectKey: "toneperfect-key" });
  await reviewOf(backend, { language: "zh-CN", kind: "syllable", sound: "nǐ", text: "你好" });
  assert.equal(tonePerfectCalls.length, 1, "the zh-CN review reaches TonePerfect, not Azure");
  backend.cleanup();
});
