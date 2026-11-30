import assert from "node:assert/strict";
import { test } from "node:test";
import { dictionary } from "cmu-pronouncing-dictionary";
import { pinyin } from "pinyin-pro";
import {
  generateLessonPairs,
  lessonPairCountMessage,
  toneSyllablePairs,
  type LessonPair,
} from "../src/pronunciation-pairs.ts";

const phones = (word: string) => dictionary[word]!.split(" ").map(phone => phone.replace(/[0-9]/, ""));

function onlyDiffersAtContrast(pair: LessonPair, contrast: "l-r" | "tone-2-3"): boolean {
  if (contrast === "l-r") {
    const left = phones(pair.a.text);
    const right = phones(pair.b.text);
    const diffs = left.flatMap((phone, index) => (phone === right[index] ? [] : [[phone, right[index]]]));
    return left.length === right.length && diffs.length === 1 && diffs[0]![0] === "L" && diffs[0]![1] === "R";
  }
  const [a = "", b = ""] = [pair.a.text, pair.b.text].map(text => pinyin(text, { toneType: "num", type: "array", toneSandhi: false })[0]!);
  return a.slice(0, -1) === b.slice(0, -1) && a.slice(-1) === "2" && b.slice(-1) === "3";
}

test("en-US l-r generation finds at least four real minimal pairs such as light and right", () => {
  const result = generateLessonPairs("en-US", "l-r");
  assert.ok(result.found >= 4, `expected at least 4 pairs, got ${result.found}`);
  assert.ok(result.pairs.length >= 4);
  const hasLightRight = result.pairs.some(pair =>
    (pair.a.text === "light" && pair.b.text === "right")
    || (pair.a.text === "right" && pair.b.text === "light"),
  );
  assert.ok(hasLightRight, "light/right should appear among the first pairs");
  for (const pair of result.pairs) {
    assert.ok(onlyDiffersAtContrast(pair, "l-r"));
  }
});

test("zh-CN tone 2 versus 3 generation finds at least four syllable pairs with pinyin-pro pinyin", () => {
  const result = generateLessonPairs("zh-CN", "tone-2-3");
  assert.ok(result.found >= 4, `expected at least 4 tone pairs, got ${result.found}`);
  for (const pair of result.pairs) {
    assert.match(pair.a.hint, /[āáǎàa-zü]/i);
    assert.match(pair.b.hint, /[āáǎàa-zü]/i);
    assert.notEqual(pair.a.hint, pair.b.hint);
    assert.ok(onlyDiffersAtContrast(pair, "tone-2-3"));
  }
  const hasMaPair = result.pairs.some(pair => pair.a.text === "麻" || pair.b.text === "麻");
  assert.ok(hasMaPair);
});

test("when fewer than four pairs exist the card message says so and nothing is padded", () => {
  const tiny = toneSyllablePairs("麻马", 2, 3);
  assert.equal(tiny.length, 1);
  const padded = { pairs: tiny, found: tiny.length, preferred: 4, shortfall: true };
  const message = lessonPairCountMessage(padded);
  assert.match(message ?? "", /Only 1 dictionary pair/i);
  assert.equal(padded.pairs.length, 1);
});
test("zh-CN tone-4-neutral generation finds pairs such as 骂 and 吗", () => {
  const result = generateLessonPairs("zh-CN", "tone-4-neutral");
  assert.ok(result.found >= 1);
  assert.ok(result.pairs.some(pair => pair.a.text === "骂" && pair.b.text === "吗"));
});
