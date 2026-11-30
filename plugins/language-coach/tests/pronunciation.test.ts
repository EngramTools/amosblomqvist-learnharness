import assert from "node:assert/strict";
import { test } from "node:test";
import { expectedPronunciation, pronunciationFor } from "../src/pronunciation.ts";

/**
 * Expected strings are the `sapi` examples of Azure's zh-CN phone set
 * (learn.microsoft.com/azure/ai-services/speech-service/speech-ssml-phonetic-sets#zh-cn),
 * where every tone is its own token: <phoneme alphabet="sapi" ph="ni 3 hao 3">你好</phoneme>.
 */
const AZURE_SAPI_EXAMPLES: [character: string, sapi: string][] = [
  // Initials table.
  ["玻", "bo 1"], ["佛", "fo 2"], ["特", "te 4"], ["哥", "ge 1"], ["知", "zhi 1"], ["日", "ri 4"], ["此", "ci 3"],
  // Finals table, including ü (written v) and üe (written ue).
  ["法", "fa 3"], ["对", "dui 4"], ["牛", "niu 2"], ["女", "nv 3"], ["略", "lue 4"], ["耳", "er 3"], ["象", "xiang 4"],
  // Whole-syllable table, where ü is already spelled u after y.
  ["鱼", "yu 2"], ["月", "yue 4"], ["圆", "yuan 2"],
  // Tone table: 八 拔 把 坝 吧 are ba 1 to ba 5.
  ["八", "ba 1"], ["拔", "ba 2"], ["把", "ba 3"], ["坝", "ba 4"], ["吧", "ba 5"],
  // Neutral tone is 5.
  ["呢", "ne 5"],
];

function ok(text: string) {
  const result = pronunciationFor(text, "zh-CN");
  assert.equal(result.status, "ok", text);
  return result.status === "ok" ? result : { value: "", markup: "" };
}

test("a Chinese reference spells the tone as its own token, as in Azure's 你好 example", () => {
  const result = ok("你好");
  assert.equal(result.value, "ni 3 hao 3");
  assert.equal(result.markup, '<phoneme alphabet="sapi" ph="ni 3 hao 3">你好</phoneme>');
});

for (const [character, sapi] of AZURE_SAPI_EXAMPLES) {
  test(`${character} is ${sapi} in Azure's zh-CN phone set`, () => {
    assert.equal(ok(character).value, sapi);
  });
}

test("pinyin-pro's neutral tone 0 is written 5 for particles", () => {
  assert.equal(ok("吗").value, "ma 5");
  assert.equal(ok("的").value, "de 5");
  assert.equal(ok("们").value, "men 5");
  assert.doesNotMatch(ok("吗的们").markup, / 0[ "]/);
});

test("ü is written v, and ü after l or n before e is written ue, in every syllable of a run", () => {
  assert.equal(ok("绿色").value, "lv 4 se 4");
  assert.equal(ok("女儿").value, "nv 3 er 2");
  assert.equal(ok("律师").value, "lv 4 shi 1");
  assert.doesNotMatch(ok("女绿略律").markup, /ü/);
});

test("a run is split at a non-Chinese character and the literal text is escaped", () => {
  const result = ok("你好, 吗 <b>");
  assert.equal(result.value, "ni 3 hao 3 ma 5");
  assert.equal(
    result.markup,
    '<phoneme alphabet="sapi" ph="ni 3 hao 3">你好</phoneme>, <phoneme alphabet="sapi" ph="ma 5">吗</phoneme> &lt;b&gt;',
  );
});

test("Chinese text without a Chinese character is unavailable", () => {
  assert.deepEqual(pronunciationFor("hello", "zh-CN"), { status: "unavailable", reason: "The reference text has no Chinese characters." });
});

test("English keeps its IPA elements, escaping text around the words", () => {
  const result = pronunciationFor("think & go", "en-US");
  assert.equal(result.status, "ok");
  assert.equal(
    result.status === "ok" ? result.markup : "",
    '<phoneme alphabet="ipa" ph="θɪŋk">think</phoneme> &amp; <phoneme alphabet="ipa" ph="ɡoʊ">go</phoneme>',
  );
});

test("a closing quote stays outside the phoneme element instead of reaching CMUdict", () => {
  const quoted = pronunciationFor("‘think’", "en-US");
  assert.equal(quoted.status, "ok");
  assert.equal(
    quoted.status === "ok" ? quoted.markup : "",
    '‘<phoneme alphabet="ipa" ph="θɪŋk">think</phoneme>’',
  );

  const sentence = pronunciationFor("He said ‘think’.", "en-US");
  assert.equal(sentence.status, "ok");
  assert.equal(
    sentence.status === "ok" ? sentence.markup : "",
    '<phoneme alphabet="ipa" ph="hi">He</phoneme> <phoneme alphabet="ipa" ph="sɛd">said</phoneme> '
      + '‘<phoneme alphabet="ipa" ph="θɪŋk">think</phoneme>’.',
  );
});

test("an apostrophe inside a word is still part of the CMUdict lookup", () => {
  const result = pronunciationFor("don't", "en-US");
  assert.equal(result.status, "ok");
  assert.equal(result.status === "ok" ? result.value : "", "doʊnt");
  assert.equal(
    result.status === "ok" ? result.markup : "",
    '<phoneme alphabet="ipa" ph="doʊnt">don&apos;t</phoneme>',
  );
});

test("a CMUdict word that ends in an apostrophe keeps it, straight or curly, while a quoted word still loses its closing quote", () => {
  for (const [text, ipa, shown] of [
    ["doin'", "duɪn", "doin&apos;"],
    ["ol'", "oʊl", "ol&apos;"],
    ["goin’", "ɡoʊən", "goin’"],
  ] as const) {
    const result = pronunciationFor(text, "en-US");
    assert.equal(result.status, "ok", text);
    assert.equal(result.status === "ok" ? result.value : "", ipa, text);
    assert.equal(result.status === "ok" ? result.markup : "", `<phoneme alphabet="ipa" ph="${ipa}">${shown}</phoneme>`, text);
  }
  const quoted = pronunciationFor("‘think’ and 'go'", "en-US");
  assert.equal(quoted.status, "ok");
  assert.equal(
    quoted.status === "ok" ? quoted.markup : "",
    '‘<phoneme alphabet="ipa" ph="θɪŋk">think</phoneme>’ <phoneme alphabet="ipa" ph="ənd">and</phoneme> '
      + '&apos;<phoneme alphabet="ipa" ph="ɡoʊ">go</phoneme>&apos;',
  );
});

test("CMUdict gives IPA phonemes for a known English word", () => {
  assert.deepEqual(expectedPronunciation("think", "en-US"), { kind: "phonemes", ipa: ["θ", "ɪ", "ŋ", "k"] });
});

test("an English word missing from CMUdict says no dictionary pronunciation", () => {
  assert.deepEqual(expectedPronunciation("qqzzvv", "en-US"), { kind: "missing" });
});

test("a drill token is looked up without its case or surrounding punctuation", () => {
  assert.deepEqual(expectedPronunciation("Think,", "en-US"), expectedPronunciation("think", "en-US"));
  assert.deepEqual(expectedPronunciation("“Don’t”", "en-US"), expectedPronunciation("don't", "en-US"));
  assert.equal(expectedPronunciation("don't", "en-US").kind, "phonemes");
});

test("pinyin-pro gives tone-marked pinyin syllables for Mandarin words", () => {
  assert.deepEqual(expectedPronunciation("你好", "zh-CN"), { kind: "syllables", pinyin: ["nǐ", "hǎo"] });
});

test("a token with no letters has no dictionary pronunciation", () => {
  assert.deepEqual(expectedPronunciation("...", "en-US"), { kind: "missing" });
  assert.deepEqual(expectedPronunciation("...", "zh-CN"), { kind: "missing" });
});

test("the drill expectation is a pure dictionary read", () => {
  assert.deepEqual(expectedPronunciation("think", "en-US"), expectedPronunciation("think", "en-US"));
});

test("the drill expects the base tone the reference audio speaks, not the sandhi-changed one", () => {
  assert.deepEqual(expectedPronunciation("不是", "zh-CN"), { kind: "syllables", pinyin: ["bù", "shì"] });
  assert.equal(pronunciationFor("不是", "zh-CN").status === "ok" && (pronunciationFor("不是", "zh-CN") as { value: string }).value, "bu 4 shi 4");
});
