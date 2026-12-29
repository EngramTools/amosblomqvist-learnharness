import assert from "node:assert/strict";
import { test } from "node:test";
import { dictionary } from "cmu-pronouncing-dictionary";
import { pinyin } from "pinyin-pro";
import { englishPhonemePairs, generateLessonPairs, toneSyllablePairs } from "../src/pronunciation-pairs.ts";
import {
  ENGLISH_CONTRAST_ALIASES,
  lessonPairCountMessage,
  type EnglishContrast,
  type LessonPair,
  type MandarinContrast,
} from "../src/pronunciation-contrasts.ts";
import { COMMON_ENGLISH_WORDS } from "./fixtures/common-english-words.ts";

const ENGLISH = Object.keys(ENGLISH_CONTRAST_ALIASES) as EnglishContrast[];
const MANDARIN: MandarinContrast[] = ["tone-1-2", "tone-2-3", "tone-3-4", "tone-4-neutral"];
const TONES: Record<MandarinContrast, [number, number]> = { "tone-1-2": [1, 2], "tone-2-3": [2, 3], "tone-3-4": [3, 4], "tone-4-neutral": [4, 0] };
const base = (phone: string) => phone.replace(/[0-9]/, "");
const phones = (word: string) => dictionary[word]!.split(" ");
const numeric = (text: string) => pinyin(text, { toneType: "num", type: "array", toneSandhi: false })[0]!;

/** The positions where the two words' stress-marked phones differ. */
function differences(pair: LessonPair): { at: number; a: string; b: string; length: number }[] {
  const left = phones(pair.a.text);
  const right = phones(pair.b.text);
  assert.equal(left.length, right.length, `${pair.a.text}/${pair.b.text} have different sound counts`);
  return left.flatMap((phone, at) => (phone === right[at] ? [] : [{ at, a: phone, b: right[at]!, length: left.length }]));
}

for (const contrast of ENGLISH) {
  test(`en-US ${contrast} cards hold only common words, one real minimal pair per distinct sound pair`, () => {
    const result = generateLessonPairs("en-US", contrast);
    const { phonemeA, phonemeB, position } = ENGLISH_CONTRAST_ALIASES[contrast];
    assert.equal(result.shortfall, false, `${contrast} found only ${result.found} pairs`);
    const all = englishPhonemePairs(contrast);
    assert.deepEqual(result.pairs, all.slice(0, 8));
    assert.equal(result.found, all.length);
    assert.ok(result.pairs.length >= 4);
    const sounds = new Set<string>();
    for (const pair of all) {
      for (const word of [pair.a.text, pair.b.text]) assert.ok(COMMON_ENGLISH_WORDS.has(word), `${word} is not a common word`);
      const [diff, ...rest] = differences(pair);
      assert.ok(diff && rest.length === 0, `${pair.a.text}/${pair.b.text} must differ in exactly one sound, stress kept`);
      assert.equal(base(diff.a), phonemeA, `${pair.a.text} carries the first sound of the contrast`);
      assert.equal(base(diff.b), phonemeB);
      if (position === "final") assert.equal(diff.at, diff.length - 1);
      const key = `${phones(pair.a.text).join(" ")}|${phones(pair.b.text).join(" ")}`;
      assert.ok(!sounds.has(key), `${pair.a.text}/${pair.b.text} repeats an earlier sound pair`);
      sounds.add(key);
    }
  });
}

test("en-US l-r puts light and right first", () => {
  const [first] = generateLessonPairs("en-US", "l-r").pairs;
  assert.deepEqual([first?.a.text, first?.b.text], ["light", "right"]);
});

test("homophones do not repeat a pair: right and write are one sound, so light pairs with only one of them", () => {
  const lightPairs = englishPhonemePairs("l-r").filter(pair => pair.a.text === "light");
  assert.equal(lightPairs.length, 1);
});

test("dh-d keeps stress when comparing, so the and duh (different vowels) are not a pair", () => {
  const texts = englishPhonemePairs("dh-d").flatMap(pair => [pair.a.text, pair.b.text]);
  assert.ok(texts.includes("they") && texts.includes("day"));
  assert.ok(!texts.includes("the") && !texts.includes("duh"));
});

test("final-t-d pairs differ at the last sound only, so a mid-word pair such as writer and rider is excluded", () => {
  const texts = englishPhonemePairs("final-t-d").flatMap(pair => [pair.a.text, pair.b.text]);
  assert.ok(texts.includes("bat") && texts.includes("bad"));
  assert.ok(!texts.includes("writer") && !texts.includes("rider"));
});

for (const contrast of MANDARIN.filter(name => name !== "tone-4-neutral")) {
  test(`zh-CN ${contrast} cards use pinyin-pro pinyin and never repeat a syllable`, () => {
    const result = generateLessonPairs("zh-CN", contrast);
    const [toneA, toneB] = TONES[contrast];
    assert.equal(result.found >= 1, true);
    const syllables = new Set<string>();
    for (const pair of result.pairs) {
      const a = numeric(pair.a.text);
      const b = numeric(pair.b.text);
      assert.equal(a.slice(0, -1), b.slice(0, -1), "both characters share the syllable");
      assert.equal(Number(a.slice(-1)) % 5, toneA);
      assert.equal(Number(b.slice(-1)) % 5, toneB);
      assert.notEqual(pair.a.hint, pair.b.hint);
      assert.ok(!syllables.has(a.slice(0, -1)), `${pair.a.text}/${pair.b.text} repeats the syllable ${a.slice(0, -1)}`);
      syllables.add(a.slice(0, -1));
    }
  });
}

test("zh-CN tone 2 versus 3 starts with ma", () => {
  const result = generateLessonPairs("zh-CN", "tone-2-3");
  assert.ok(result.pairs.some(pair => pair.a.text === "麻" && pair.b.text === "马"));
});

/** The last syllable of a tone-marked hint, split into its letters and tone (0 is neutral). */
function lastSyllable(side: LessonPair["a"]): { letters: string; tone: number } {
  const letters = pinyin(side.text, { toneType: "none", type: "array", toneSandhi: false }).at(-1)!;
  const tail = side.hint.normalize("NFD").match(/(?:[a-z][\u0300-\u036f]*)/g)!.slice(-letters.length).join("");
  assert.equal(tail.replace(/[\u0300\u0301\u0304\u030c]/g, "").normalize("NFC"), letters, `${side.hint} does not end in ${letters}`);
  const mark = /[\u0300\u0301\u0304\u030c]/.exec(tail)?.[0];
  return { letters, tone: mark ? "\u0304\u0301\u030c\u0300".indexOf(mark) + 1 : 0 };
}

test("zh-CN tone-4-neutral has enough pairs, each ending in one syllable said in tone 4 and then neutral", () => {
  const result = generateLessonPairs("zh-CN", "tone-4-neutral");
  assert.ok(result.pairs.length >= 6);
  assert.equal(result.shortfall, false);
  assert.deepEqual([result.pairs[0]?.a.text, result.pairs[0]?.b.text], ["骂", "吗"]);
  for (const { a, b } of result.pairs) {
    assert.notEqual(a.text, b.text);
    const [four, neutral] = [lastSyllable(a), lastSyllable(b)];
    assert.equal(four.letters, neutral.letters, `${a.text}/${b.text} end in different syllables`);
    assert.deepEqual([four.tone, neutral.tone], [4, 0], `${a.text}/${b.text}`);
  }
});

test("a lexicon override leaves the curated word pairs out", () => {
  const result = generateLessonPairs("zh-CN", "tone-4-neutral", { lexicon: "骂吗" });
  assert.equal(result.found, 1);
});

test("a syllable with several characters pairs the first one listed, once", () => {
  const pairs = toneSyllablePairs("机鸡急极", 1, 2);
  assert.deepEqual(pairs.map(pair => [pair.a.text, pair.b.text]), [["机", "急"]]);
});

test("when fewer than four pairs exist nothing is padded", () => {
  const tiny = toneSyllablePairs("麻马", 2, 3);
  assert.equal(tiny.length, 1);
  assert.match(lessonPairCountMessage({ found: tiny.length, shortfall: true }) ?? "", /Only 1 dictionary pair/i);
  assert.equal(lessonPairCountMessage({ found: 5, shortfall: false }), undefined);
});
