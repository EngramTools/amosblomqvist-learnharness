import assert from "node:assert/strict";
import { test } from "node:test";
import { isSubstitution } from "../src/heard-sounds.ts";
import type { AssessmentResult } from "../src/judge-types.ts";
import { gradeReadAloud } from "../src/read-aloud-grade.ts";
import { weakObservations } from "../src/weak-sounds.ts";
import { backendFixture, MINUTE, reviewOf, START } from "./support/spoken-review-fixture.ts";

/** A one-word English drill scored 97 overall, with each sound as [expected, score, heard]. */
function drill(word: string, ...sounds: [string, number, string][]): AssessmentResult {
  const phonemes = sounds.map(([phoneme, score, heard]) => ({ phoneme, score, heard: [heard] }));
  return { status: "ok", words: [{ word, score: 97, phonemes }], scores: { accuracy: 97, fluency: 90, completeness: 100 } };
}

const think = (score: number, heard: string) => drill("think", ["θ", score, heard], ["ɪ", 97, "ɪ"], ["ŋ", 97, "ŋ"], ["k", 97, "k"]);
const weather = (heard: string) => drill("weather", ["w", 97, "w"], ["ɛ", 97, "ɛ"], ["ð", 76, heard], ["ɚ", 97, "ɚ"]);

for (const [word, sound, judged] of [["think", "θ", think(88, "s")], ["weather", "ð", weather("z")]] as const) {
  test(`${sound} heard as another sound in two drills creates one review item`, async () => {
    let now = START;
    const backend = backendFixture({ now: () => now, assessment: () => judged });
    await backend.grade({ text: word, language: "en-US" }, "question-1");
    now += MINUTE;
    await backend.grade({ text: word, language: "en-US" }, "question-2");
    now += 7 * 24 * 60 * MINUTE;
    assert.deepEqual((await backend.dueItems()).map(item => item.sound), [sound]);
    backend.cleanup();
  });
}

test("a high-scoring θ heard as s is observed with its word as the example", () => {
  const [observation] = weakObservations("en-US", gradeReadAloud("think", "en-US", think(88, "s")));
  assert.equal(observation?.sound, "θ");
  assert.equal(observation?.example, "think");
});

test("notation, allophone and reduction differences are not substitutions", () => {
  const same: [string, string][] = [
    ["θ", "θ"], ["i", "ˈiː"], ["ɡ", "g"], ["ɹ", "r"], ["ɚ", "ɝ"], ["ɚ", "ə"], ["ɑ", "ɑɹ"], ["t", "ɾ"], ["d", "ɾ"], ["t", "d"],
    ["ə", "ɪ"], ["ʌ", "ə"], ["ɔ", "ɑ"], ["tʃ", "t͡ʃ"],
  ];
  for (const [expected, heard] of same) assert.equal(isSubstitution(expected, heard), false, `${expected} heard ${heard}`);
  assert.equal(isSubstitution("i", "ɪ"), false, "happy");
  assert.equal(isSubstitution("i", "ɪ", ["z"]), false, "cities");
  assert.equal(isSubstitution("i", "ɪ", ["p"]), true, "sheep heard as ship");
  for (const [expected, heard] of [["θ", "s"], ["ð", "z"], ["ð", "d"], ["v", "w"], ["ɪ", "i"], ["ɹ", "l"]] as const) {
    assert.equal(isSubstitution(expected, heard), true, `${expected} heard ${heard}`);
  }
});

test("only r after th and d after n may be heard as the sound before", () => {
  assert.equal(isSubstitution("d", "n", [], "n"), false, "and");
  assert.equal(isSubstitution("ɹ", "θ", ["i"], "θ"), false, "three");
  assert.equal(isSubstitution("d", "n", ["ɔ", "ɡ"]), true, "dog heard as nog");
  assert.equal(isSubstitution("t", "s", [], "s"), true, "best without its t");
  assert.equal(isSubstitution("d", "l", [], "l"), true, "cold without its d");
});

test("speech that matches the judge's own reference is right when the dictionary lists another reading", () => {
  const live = (heard: string): AssessmentResult => ({
    status: "ok",
    words: [{ word: "live", score: 97, phonemes: [["l", "l"], ["ɪ", heard], ["v", "v"]].map(([phoneme, best]) => ({ phoneme: phoneme!, score: 97, heard: [best!] })) }],
    scores: { accuracy: 97, fluency: 90, completeness: 100 },
  });
  const right = gradeReadAloud("live", "en-US", live("ɪ"));
  assert.equal(right.status === "ok" && right.words[0]?.phonemes?.[1]?.phoneme, "aɪ");
  assert.deepEqual(weakObservations("en-US", right), []);
  assert.equal(weakObservations("en-US", gradeReadAloud("live", "en-US", live("æ"))).length, 1);
});

test("only a word-final z or v may be devoiced", () => {
  assert.equal(isSubstitution("z", "s"), false, "is");
  assert.equal(isSubstitution("v", "f"), false, "of");
  assert.equal(isSubstitution("z", "s", ["u"]), true, "zoo");
  assert.equal(isSubstitution("v", "f", ["ɛ", "ɹ", "i"]), true, "very");
  assert.equal(isSubstitution("θ", "s"), true, "mouth");
  assert.equal(isSubstitution("ð", "z"), true, "breathe");
});

test("correct speech with notation differences records nothing", () => {
  const judged = drill("water", ["w", 97, "w"], ["ɔ", 90, "ɑ"], ["t", 80, "ɾ"], ["ɚ", 85, "ə"]);
  assert.deepEqual(weakObservations("en-US", gradeReadAloud("water", "en-US", judged)), []);
});

test("a substitution in a spoken review rates Again and keeps the judge's score", async () => {
  let now = START;
  let judged = think(88, "s");
  const backend = backendFixture({ now: () => now, assessment: () => judged });
  await backend.grade({ text: "think", language: "en-US" }, "question-1");
  await backend.grade({ text: "think", language: "en-US" }, "question-2");
  now += 7 * 24 * 60 * MINUTE;
  const [item] = await backend.dueItems();
  assert.ok(item);
  judged = think(97, "s");
  const { review } = await reviewOf(backend, { language: item.language, kind: item.kind, sound: item.sound, text: item.text });
  assert.equal(review.rating, "Again");
  assert.equal(review.score, 97);
  backend.cleanup();
});

/** A TonePerfect-shaped 你 scored 72, with one tone verdict. */
function ni(decision: string, heard: number): AssessmentResult {
  const tone = { expected: 3, heard, score: 62, decision };
  return {
    status: "ok",
    words: [{ word: "你", score: 72 }],
    syllables: [{ syllable: "你", pinyin: "ni3", score: 72, tone }],
    scores: { accuracy: 72 },
  };
}

test("a Mandarin tone marked for review is weak at any score; uncertain or matching is not", () => {
  const sounds = (judged: AssessmentResult) => weakObservations("zh-CN", gradeReadAloud("你", "zh-CN", judged)).map(entry => entry.sound);
  assert.deepEqual(sounds(ni("review", 2)), ["nǐ"]);
  assert.deepEqual(sounds(ni("uncertain", 2)), []);
  assert.deepEqual(sounds(ni("review", 3)), []);
});
