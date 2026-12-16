import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { sendJson, stubSpeechServer, type StubServer } from "./support/http-stub.ts";
import { recordingOf, speakingBackend, type SpeakingBackend } from "./support/speaking-backend.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(here, "fixtures", name), "utf8"));
const EN = fixture("azure-unscripted-en-us.json");
const ZH = fixture("azure-unscripted-zh-cn.json");
const NO_KEY = "Add an Azure Speech key in Language coach settings.";

const stubs: StubServer[] = [];
after(async () => { for (const stub of stubs) await stub.close(); });

async function stub(answer: unknown, status = 200): Promise<StubServer> {
  const server = await stubSpeechServer((_request, response) => sendJson(response, status, answer));
  stubs.push(server);
  return server;
}

/** A backend with Azure (and optionally TonePerfect) pointed at stubs; the Azure key and region are saved unless `keys` is false. */
async function backend(azure: StubServer, extra: { tonePerfect?: StubServer; keys?: boolean } = {}): Promise<SpeakingBackend> {
  const b = speakingBackend({
    judge: { endpointBase: azure.host },
    tonePerfectJudge: extra.tonePerfect ? { endpointBase: extra.tonePerfect.host } : undefined,
  });
  if (extra.keys !== false) await b.call("save-settings", { key: "azure-key", region: "westus" });
  if (extra.tonePerfect) await b.call("save-settings", { tonePerfectKey: "tp-key" });
  return b;
}

async function sentence(b: SpeakingBackend, targetWord: string, locale = "en-US", recording = recordingOf()) {
  return b.call("assess-own-sentence", { recording, targetWord, locale }) as Promise<Record<string, any>>;
}

test("en-US: the unscripted request carries an empty reference text, and the matched word's phonemes come back", async () => {
  const azure = await stub(EN);
  const b = await backend(azure);
  const result = await sentence(b, "friends");
  assert.equal(azure.requests.length, 1);
  const header = JSON.parse(Buffer.from(String(azure.requests[0]!.headers["pronunciation-assessment"]), "base64").toString());
  assert.equal(header.ReferenceText, "");
  assert.equal(header.EnableMiscue, false);
  assert.equal(result.status, "ok");
  assert.equal(result.recognised, "Last weekend I went to the park with my friends.");
  assert.equal(result.understood, true);
  assert.equal(result.scores.accuracy, 98);
  assert.equal(result.scores.fluency, 100);
  assert.equal(result.word.word, "friends");
  assert.deepEqual(result.word.phonemes.map((sound: { phoneme: string }) => sound.phoneme), ["f", "ɹ", "ɛ", "n", "d", "z"]);
  assert.equal(result.words.length, 10);
  b.cleanup();
});

test("zh-CN: 朋友 is found inside the Azure word 和朋友, whose syllables come back", async () => {
  const azure = await stub(ZH);
  const b = await backend(azure);
  const result = await sentence(b, "朋友", "zh-CN");
  const header = JSON.parse(Buffer.from(String(azure.requests[0]!.headers["pronunciation-assessment"]), "base64").toString());
  assert.deepEqual([header.ReferenceText, header.EnableMiscue, header.PhonemeAlphabet, header.EnableProsodyAssessment], ["", false, "SAPI", undefined], "zh-CN is unscripted with SAPI phonemes and no prosody");
  assert.equal(result.understood, true);
  assert.equal(result.word.word, "和朋友");
  assert.deepEqual(result.word.syllables.map((syllable: { syllable: string }) => syllable.syllable), ["he2", "peng2", "you3"]);
  assert.equal((await sentence(b, "同学", "zh-CN")).understood, false);
  assert.equal((await sentence(b, "同学", "zh-CN")).word, null);
  b.cleanup();
});

/** A recognition of `text` with the Azure words given in order. */
const recognition = (text: string) => ({
  RecognitionStatus: "Success",
  DisplayText: text,
  NBest: [{ AccuracyScore: 90, FluencyScore: 80, Words: text.split(/\s+/).filter(Boolean).map(word => ({ Word: word.toLowerCase().replace(/[^\p{L}]/gu, ""), AccuracyScore: 90, ErrorType: "None" })) }],
});

const understoodCases: Array<[string, string, string, boolean]> = [
  ["en-US", "go", "I went home", true],
  ["en-US", "friend", "My friends came", true],
  ["en-US", "park", "The PARK, today!", true],
  ["en-US", "art", "A party tonight", false],
  ["en-US", "park", "", false],
];

for (const [locale, target, text, expected] of understoodCases) {
  test(`understood rule: ${locale} target "${target}" in "${text}" is ${expected}`, async () => {
    const b = await backend(await stub(recognition(text)));
    const result = await sentence(b, target, locale);
    assert.equal(result.understood, expected);
    if (!expected) assert.equal(result.word, null);
    b.cleanup();
  });
}

test("understood rule: zh-CN 我 is not found in 我们 and is found as its own token", async () => {
  const run = async (text: string, segments: string[]) => {
    const server = await stub({ RecognitionStatus: "Success", DisplayText: text, NBest: [{ AccuracyScore: 90, FluencyScore: 80, Words: [] }] });
    const b = speakingBackend({ judge: { endpointBase: server.host }, segmenter: () => segments });
    await b.call("save-settings", { key: "azure-key", region: "westus" });
    const result = await sentence(b, "我", "zh-CN");
    b.cleanup();
    return result.understood;
  };
  assert.equal(await run("我们去", ["我们", "去"]), false);
  assert.equal(await run("我去", ["我", "去"]), true);
});

type ChineseCase = { text: string; words: string[]; target: string; segments?: string[] };

/** A zh-CN recognition of `text` whose Azure words are `words`, judged with the real segmenter unless `segments` is given. */
async function chineseSentence({ text, words, target, segments }: ChineseCase) {
  const server = await stub({ RecognitionStatus: "Success", DisplayText: text, NBest: [{ AccuracyScore: 90, FluencyScore: 80, Words: words.map(Word => ({ Word, AccuracyScore: 90, ErrorType: "None" })) }] });
  const b = speakingBackend({ judge: { endpointBase: server.host }, segmenter: segments && (() => segments) });
  await b.call("save-settings", { key: "azure-key", region: "westus" });
  try {
    return await sentence(b, target, "zh-CN");
  } finally {
    b.cleanup();
  }
}

test("understood rule: zh-CN list words the segmenter splits are found whole, as the reader shows them", async () => {
  const thanks = await chineseSentence({ text: "不客气。", words: ["不客气"], target: "不客气" });
  assert.equal(thanks.understood, true, "不|客气 is the list word 不客气");
  assert.equal(thanks.word.word, "不客气");
  const china = await chineseSentence({ text: "我觉得中国很好。", words: ["我", "觉得", "中国", "很好"], target: "中国" });
  assert.equal(china.understood, true, "中|国 is the list word 中国");
  assert.equal(china.word.word, "中国");
  const real = await chineseSentence({ text: "我们去", words: ["我们", "去"], target: "我" });
  assert.equal(real.understood, false, "the real segmenter and the list keep 我们 whole");
});

test("the matched word is the Azure word at the match, not the first word containing it", async () => {
  const b = await backend(await stub(recognition("The party had art.")));
  const english = await sentence(b, "art");
  b.cleanup();
  assert.equal(english.understood, true);
  assert.equal(english.word.word, "art");
  const skipped = await backend(await stub({ ...recognition("The party had art."), NBest: [{ AccuracyScore: 90, FluencyScore: 80, Words: ["the", "had", "art"].map(Word => ({ Word, AccuracyScore: 90, ErrorType: "None" })) }] }));
  const uncovered = await sentence(skipped, "party");
  skipped.cleanup();
  assert.deepEqual([uncovered.understood, uncovered.word], [true, null], "no Azure word covers party, so no later word stands in");
  const chinese = await chineseSentence({ text: "我们和我", words: ["我们", "和", "我"], target: "我", segments: ["我们", "和", "我"] });
  assert.equal(chinese.understood, true);
  assert.equal(chinese.word.word, "我");
});

test("an unscripted reply without an accuracy or fluency score is unavailable, never a zero", async () => {
  for (const scores of [{ AccuracyScore: 90 }, { FluencyScore: 80 }]) {
    const b = await backend(await stub({ RecognitionStatus: "Success", DisplayText: "My friends came.", NBest: [{ ...scores, Words: [] }] }));
    assert.deepEqual(await sentence(b, "friend"), { status: "unavailable", reason: "Azure returned an unexpected pronunciation payload." }, JSON.stringify(scores));
    b.cleanup();
  }
});

test("unreadable Mandarin word data makes a zh-CN sentence unavailable instead of unheard", async () => {
  const server = await stub(ZH);
  const b = speakingBackend({ judge: { endpointBase: server.host } }, "not json");
  await b.call("save-settings", { key: "azure-key", region: "westus" });
  assert.deepEqual(await sentence(b, "朋友", "zh-CN"), { status: "unavailable", reason: "Mandarin word data is unavailable" });
  b.cleanup();
});

test("targets that normalise to nothing are rejected with no request", async () => {
  const azure = await stub(EN);
  const b = await backend(azure);
  for (const target of ["", "   ", "。"]) await assert.rejects(sentence(b, target), /Expected a target word\./);
  assert.equal(azure.requests.length, 0);
  b.cleanup();
});

test("a missing key or region is the existing unavailable reason, with no request", async () => {
  const azure = await stub(EN);
  const noKey = await backend(azure, { keys: false });
  assert.deepEqual(await sentence(noKey, "friends"), { status: "unavailable", reason: NO_KEY });
  await noKey.call("save-settings", { key: "azure-key" });
  const noRegion = await sentence(noKey, "friends");
  assert.equal(noRegion.status, "unavailable");
  assert.match(noRegion.reason, /region/);
  assert.equal(azure.requests.length, 0);
  noKey.cleanup();
});

test("a non-Success status, an HTTP 400, and a clip over 30 seconds are refused", async () => {
  const silent = await backend(await stub({ RecognitionStatus: "InitialSilenceTimeout" }));
  assert.deepEqual(await sentence(silent, "friends"), { status: "unavailable", reason: "Azure heard only silence at the start of the recording." });
  silent.cleanup();

  const rejecting = await stub({}, 400);
  const drifted = await backend(rejecting);
  const failed = await sentence(drifted, "friends");
  assert.equal(failed.status, "unavailable");
  assert.match(failed.reason, /400/);
  const requests = rejecting.requests.length;
  await assert.rejects(sentence(drifted, "friends", "en-US", recordingOf(31)), /Recording is too long \(30 seconds at most\)\./);
  assert.equal(rejecting.requests.length, requests);
  drifted.cleanup();
});

test("zh-CN routing: the word goes to TonePerfect, the sentence only to Azure; with Azure alone the word goes to Azure", async () => {
  const azure = await stub(ZH);
  const tonePerfect = await stub({});
  const b = await backend(azure, { tonePerfect });
  const word = await b.call("grade-passage-word", { recording: recordingOf(), word: "朋友", locale: "zh-CN" }) as { status: string };
  assert.ok(tonePerfect.requests.length > 0, "TonePerfect judged the word");
  assert.equal(azure.requests.length, 0);
  assert.equal(typeof word.status, "string");
  const before = tonePerfect.requests.length;
  await sentence(b, "朋友", "zh-CN");
  assert.equal(azure.requests.length, 1);
  assert.equal(tonePerfect.requests.length, before);
  b.cleanup();

  const only = await backend(azure);
  await only.call("grade-passage-word", { recording: recordingOf(), word: "朋友", locale: "zh-CN" });
  assert.equal(azure.requests.length, 2);
  only.cleanup();
});

test("the handlers write nothing to the learner or review stores, and the README discloses the sentence clip", async () => {
  const b = await backend(await stub(EN));
  const before = fs.readdirSync(b.dataDirectory).sort();
  const learner = path.join(b.dataDirectory, "learner.json");
  const learnerBefore = fs.existsSync(learner) ? fs.readFileSync(learner, "utf8") : undefined;
  await sentence(b, "friends");
  await b.call("grade-passage-word", { recording: recordingOf(), word: "park", locale: "en-US" });
  assert.deepEqual(fs.readdirSync(b.dataDirectory).sort(), before);
  assert.equal(fs.existsSync(learner) ? fs.readFileSync(learner, "utf8") : undefined, learnerBefore);
  b.cleanup();
  assert.match(fs.readFileSync(path.join(here, "..", "README.md"), "utf8"), /free-sentence clip in the\s+passage speaking step is sent to Azure regardless/);
});
