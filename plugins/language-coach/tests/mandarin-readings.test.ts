import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { setMandarinReadings } from "../src/mandarin-readings.ts";
import { expectedPronunciation, pronunciationFor } from "../src/pronunciation.ts";
import type { LanguageVocabulary } from "../src/vocab-lookup.ts";

/** Rows as the built word list writes them: joined syllables, neutral tones unmarked, sandhi on 一 and 不. */
const ROWS = {
  朋友: "péngyou", 东西: "dōngxi", 地方: "dìfang", 谢谢: "xièxie", 喜欢: "xǐhuan", 不是: "búshì", 一个: "yí gè",
  一会儿: "yíhuìr", 客气: "kèqi", 女儿: "nǚ’ér", 重要: "zhǒngxx",
};

const vocabulary: LanguageVocabulary = {
  status: "ready",
  words: new Map(Object.entries(ROWS).map(([word, pronunciation]) => [word, { pronunciation, band: 1 }])),
  aliases: new Map(),
  inflections: new Map(),
  glosses: {},
};

beforeEach(() => setMandarinReadings(vocabulary));
afterEach(() => setMandarinReadings({ status: "empty" }));

function drill(text: string): string[] {
  const expected = expectedPronunciation(text, "zh-CN");
  return expected.kind === "syllables" ? expected.pinyin : [];
}

function sapi(text: string): string {
  const spoken = pronunciationFor(text, "zh-CN");
  return spoken.status === "ok" ? spoken.value : "";
}

for (const [word, pinyin, phones] of [
  ["朋友", "péng you", "peng 2 you 5"],
  ["东西", "dōng xi", "dong 1 xi 5"],
  ["地方", "dì fang", "di 4 fang 5"],
  ["谢谢", "xiè xie", "xie 4 xie 5"],
  ["不是", "bù shì", "bu 4 shi 4"],
  ["一个", "yī gè", "yi 1 ge 4"],
  ["你好", "nǐ hǎo", "ni 3 hao 3"],
  ["女儿", "nǚ ér", "nv 3 er 2"],
] as const) {
  test(`${word} is ${pinyin} in the drill and in the reference audio`, () => {
    assert.equal(drill(word).join(" "), pinyin);
    assert.equal(sapi(word), phones);
  });
}

test("an erhua word keeps one entry per character and its neighbour's reading", () => {
  assert.deepEqual(drill("一会儿"), ["yī", "huì", "er"]);
  assert.equal(sapi("一会儿"), "yi 1 hui 4 er 5");
});

test("words inside a sentence are corrected and every other syllable is kept", () => {
  assert.deepEqual(drill("我的朋友喜欢吃东西。"), ["wǒ", "de", "péng", "you", "xǐ", "huan", "chī", "dōng", "xi"]);
  assert.equal(sapi("我的朋友喜欢吃东西。"), "wo 3 de 5 peng 2 you 5 xi 3 huan 5 chi 1 dong 1 xi 5");
});

test("a listed word is found inside a longer segment, and never across punctuation", () => {
  assert.deepEqual(drill("好朋友"), ["hǎo", "péng", "you"]);
  assert.deepEqual(drill("东，西"), ["dōng", "xī"]);
});

test("a reading that does not spell the word's characters is ignored", () => {
  assert.deepEqual(drill("重要"), ["zhòng", "yào"]);
});

test("mixed-script and normalized tokens never get misaligned readings", () => {
  for (const text of ["hello朋友", "朋友abc", "ＡＢ朋友", "朋友1"]) {
    const expected = expectedPronunciation(text, "zh-CN");
    const syllables = expected.kind === "syllables" ? expected.pinyin : [];
    assert.ok(!syllables.includes("péng") || !syllables.includes("you") || syllables.indexOf("péng") + 1 === syllables.indexOf("you"), text);
    assert.ok(syllables.every(syllable => syllable !== "you" || syllables[syllables.indexOf(syllable) - 1] === "péng"), text);
  }
});

test("without a word list the readings are pinyin-pro's", () => {
  setMandarinReadings({ status: "unreadable" });
  assert.deepEqual(drill("朋友"), ["péng", "yǒu"]);
  assert.equal(sapi("朋友"), "peng 2 you 3");
});
