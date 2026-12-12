import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { isBuildEntry } from "../scripts/build.mjs";
import { buildMandarinVocab, MANDARIN_PINS } from "../scripts/vocab-build.mjs";
// @ts-ignore untyped repo script
import { validateBuiltPackage } from "../../../scripts/plugin-dist-validate.mjs";
import { buildFixtureDist, fixtureFetch, fixturePins, tempFolder } from "./support/vocab-fixture.ts";
import { runBuild } from "../scripts/build.mjs";
import { activate } from "../src/backend.ts";
import type { PluginBackendContext } from "learnharness-plugin-api";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });

const MANDARIN_FILES = ["zh-CN-glosses.NOTICE.txt", "zh-CN-glosses.json", "zh-CN.json"];
const read = (directory: string, name: string) => JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"));

async function build(extra: { cacheDirectory?: string; outputDirectory?: string; fetchFile?: typeof fixtureFetch } = {}) {
  const root = tempFolder("vocab-build-", temporary);
  const options = { cacheDirectory: path.join(root, "cache"), outputDirectory: path.join(root, "vocab"), fetchFile: fixtureFetch, pins: fixturePins, ...extra };
  await buildMandarinVocab(options);
  return options;
}

test("builds exactly the three files with lowest levels, NFC headwords and all glosses", async () => {
  const { outputDirectory } = await build();
  assert.deepEqual(fs.readdirSync(outputDirectory).sort(), MANDARIN_FILES);
  const rows: [string, string, number][] = read(outputDirectory, "zh-CN.json");
  const words = rows.map(row => row[0]);
  assert.equal(new Set(words).size, words.length);
  assert.deepEqual(rows.find(row => row[0] === "学习"), ["学习", "xuéxí", 1]);
  assert.deepEqual(rows.find(row => row[0] === "瓶颈"), ["瓶颈", "píngjǐng", 7]);
  assert.ok(words.includes("café") && words.every(word => word === word.normalize("NFC")));
  const glosses = read(outputDirectory, "zh-CN-glosses.json");
  assert.deepEqual(Object.keys(glosses).sort(), words.filter(word => glosses[word]).sort());
  assert.deepEqual(glosses["学习"], ["to learn", "to study", "(literary) practice"]);
  assert.deepEqual(glosses["瓶颈"], ["bottleneck"]);
  assert.equal(glosses["你好吗"], undefined);
  const notice = fs.readFileSync(path.join(outputDirectory, "zh-CN-glosses.NOTICE.txt"), "utf8");
  assert.ok(notice.includes("CC BY-SA 4.0") && notice.includes("CC-CEDICT"));
});

const WRONG_BYTES = new TextEncoder().encode("wrong bytes");
const WRONG_SHA256 = crypto.createHash("sha256").update(WRONG_BYTES).digest("hex");

for (const key of ["hsk", "cedict"] as const) {
  test(`a wrong ${key} download under its production pin names the file and both exact hashes and writes nothing`, async () => {
    const pin = MANDARIN_PINS[key];
    // The other source comes from the fixtures, so the build reaches this pin's download.
    const pins = { ...fixturePins, [key]: pin };
    const root = tempFolder("vocab-bad-", temporary);
    const outputDirectory = path.join(root, "vocab");
    const fetched: string[] = [];
    const fetchFile = async (url: string) => { fetched.push(url); return url === pin.url ? WRONG_BYTES : fixtureFetch(url); };
    await assert.rejects(
      buildMandarinVocab({ cacheDirectory: path.join(root, "cache"), outputDirectory, fetchFile, pins }),
      { message: `Downloaded ${pin.name} has the wrong checksum: expected sha256 ${pin.sha256}, got ${WRONG_SHA256}.` },
    );
    assert.ok(fetched.includes(pin.url));
    assert.equal(fs.existsSync(outputDirectory), false);
    assert.equal(fs.existsSync(path.join(root, "cache", pin.name)), false);
  });
}

// hsk3_words.json stores the top band as "7-9"; anything else, the bare number 7 included, is a changed source.
for (const level of [7, "7–9", "3", 0]) {
  test(`an unknown HSK level ${JSON.stringify(level)} fails the build, names the headword and writes nothing`, async () => {
    const bytes = new TextEncoder().encode(JSON.stringify([{ hanzi: "瓶颈", pinyin: "píngjǐng", level, en: "bottleneck" }]));
    const hsk = { ...fixturePins.hsk, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
    const root = tempFolder("vocab-level-", temporary);
    const outputDirectory = path.join(root, "vocab");
    const fetchFile = async (url: string) => (url === hsk.url ? bytes : fixtureFetch(url));
    await assert.rejects(
      buildMandarinVocab({ cacheDirectory: path.join(root, "cache"), outputDirectory, fetchFile, pins: { ...fixturePins, hsk } }),
      { message: `hsk3_words.json: unexpected level ${JSON.stringify(level)} for 瓶颈.` },
    );
    assert.equal(fs.existsSync(outputDirectory), false);
  });
}

test("the production pins hold the recorded sha256 values", () => {
  assert.equal(MANDARIN_PINS.hsk.sha256, "9c0125b02eb2beefa41a2dc871ac29b44cb784c2b1b78b318323c1f7ed137d68");
  assert.equal(MANDARIN_PINS.cedict.sha256, "dc89df06ab949a7da7d61de3531ebfa80366b02255e42ab04c1039de08ed6d08");
});

test("build entry runs when invoked through a symlinked path", () => {
  const script = fileURLToPath(new URL("../scripts/build.mjs", import.meta.url));
  const folder = tempFolder("build-link-", temporary);
  const link = path.join(folder, "build.mjs");
  fs.symlinkSync(script, link);
  assert.equal(isBuildEntry(link), true);
  assert.equal(isBuildEntry(script), true);
  assert.equal(isBuildEntry(fileURLToPath(new URL("../scripts/vocab-build.mjs", import.meta.url))), false);
  assert.equal(isBuildEntry(path.join(folder, "missing.mjs")), false);
});

test("a bad cached file is fetched again once, and a warm cache builds offline", async () => {
  const root = tempFolder("vocab-cache-", temporary);
  const cacheDirectory = path.join(root, "cache");
  fs.mkdirSync(cacheDirectory);
  fs.writeFileSync(path.join(cacheDirectory, "cedict.json"), "tampered");
  let fetched = 0;
  const counting = async (url: string) => { fetched++; return fixtureFetch(url); };
  await build({ cacheDirectory, fetchFile: counting });
  assert.equal(fetched, 2);
  await build({ cacheDirectory, fetchFile: async () => { throw new Error("offline"); } });
});

test("a rebuild replaces stale output atomically; a failed build leaves it untouched", async () => {
  const options = await build();
  const folder = options.outputDirectory;
  fs.writeFileSync(path.join(folder, "stale.txt"), "old");
  await buildMandarinVocab(options);
  assert.deepEqual(fs.readdirSync(folder).sort(), MANDARIN_FILES);
  assert.deepEqual(fs.readdirSync(path.dirname(folder)).sort(), ["cache", "vocab"]);
  fs.writeFileSync(path.join(folder, "stale.txt"), "old");
  const snapshot = () => ["stale.txt", ...MANDARIN_FILES].sort().map(name => fs.readFileSync(path.join(folder, name), "utf8"));
  const before = snapshot();
  const cacheDirectory = path.join(path.dirname(folder), "fresh");
  await assert.rejects(buildMandarinVocab({ ...options, cacheDirectory, fetchFile: async () => new Uint8Array([1]) }), /checksum/);
  assert.deepEqual(fs.readdirSync(folder).sort(), ["stale.txt", ...MANDARIN_FILES].sort());
  assert.deepEqual(snapshot(), before);
});

test("glosses are ordered by reading: the HSK reading first, then lowercase, then proper nouns", async () => {
  const dist = await buildFixtureDist(temporary);
  const glosses = read(path.join(dist, "vocab"), "zh-CN-glosses.json");
  assert.deepEqual(glosses["都"], [
    "all; both; entirely", "(used in negative constructions) even", "already", "even", "also",
    "capital city", "metropolis",
    "surname Du",
  ]);
  assert.deepEqual(glosses["椅子"], ["stool", "chair", "seat"]);
  assert.deepEqual(glosses["学习"], ["to learn", "to study", "(literary) practice"]);
  const lookup = backendAt(dist);
  const found = await lookup("都") as { status: string; glosses?: string[] };
  assert.equal(found.status, "found");
  assert.deepEqual(found.glosses, glosses["都"]);
});

// hsk3_words.json writes "pian2yi5"; CC-CEDICT spaces its syllables, "pian2 yi5".
test("a multi-syllable HSK reading matches CC-CEDICT's spaced syllables, so 便宜 leads with cheap", async () => {
  const { outputDirectory } = await build();
  assert.deepEqual(read(outputDirectory, "zh-CN-glosses.json")["便宜"], [
    "cheap; inexpensive", "small advantages", "to let sb off lightly",
    "convenient",
  ]);
});

test("a headword with two HSK readings orders its glosses by the first row's reading, the one its card shows", async () => {
  const { outputDirectory } = await build();
  const rows: [string, string, number][] = read(outputDirectory, "zh-CN.json");
  assert.deepEqual(rows.find(row => row[0] === "中"), ["中", "zhōng", 1]);
  assert.deepEqual(read(outputDirectory, "zh-CN-glosses.json")["中"], [
    "within; among; in", "middle; center",
    "to hit (the mark)", "to be hit by", "to win (a prize, a lottery)",
    "China", "Chinese", "surname Zhong",
  ]);
});

test("a failed runBuild keeps the previous dist and every file it had", async () => {
  const root = tempFolder("vocab-dist-keep-", temporary);
  const distDirectory = path.join(root, "dist");
  const common = { distDirectory, cacheDirectory: path.join(root, "cache"), pins: fixturePins, englishPins: fixturePins };
  await runBuild({ ...common, fetchFile: fixtureFetch });
  const snapshot = () => new Map(
    fs.readdirSync(distDirectory, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => [path.join(entry.parentPath, entry.name), fs.readFileSync(path.join(entry.parentPath, entry.name))]),
  );
  const before = snapshot();
  const offline = async () => { throw new Error("offline"); };
  await assert.rejects(runBuild({ ...common, cacheDirectory: path.join(root, "cold"), fetchFile: offline }), /offline/);
  await assert.rejects(runBuild({ ...common, fetchFile: async () => new Uint8Array([1]), cacheDirectory: path.join(root, "cold2") }), /checksum/);
  const after = snapshot();
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
  for (const [name, bytes] of before) assert.deepEqual(after.get(name), bytes, name);
});

test("a headword with no matching reading keeps CC-CEDICT file order", async () => {
  const hsk = Buffer.from(JSON.stringify([{ hanzi: "都", pinyin: "dōu", pinyin_numbered: "zzz9", level: 1, en: "all" }]));
  const cedict = Buffer.from(JSON.stringify([
    { traditional: "都", simplified: "都", pinyin: "Du1", english: ["surname Du"] },
    { traditional: "都", simplified: "都", pinyin: "dou1", english: ["all"] },
  ]));
  const sha = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
  const pins = {
    hsk: { name: "hsk.json", url: "u:hsk", sha256: sha(hsk) },
    cedict: { name: "cedict.json", url: "u:cedict", sha256: sha(cedict) },
  };
  const out = path.join(tempFolder("vocab-unmatched-", temporary), "vocab");
  await buildMandarinVocab({
    cacheDirectory: tempFolder("vocab-unmatched-cache-", temporary), outputDirectory: out, pins,
    fetchFile: async (url: string) => (url === "u:hsk" ? hsk : cedict),
  });
  assert.deepEqual(read(out, "zh-CN-glosses.json")["都"], ["surname Du", "all"]);
});

function backendAt(directory: string) {
  const handlers = new Map<string, (input: unknown) => unknown>();
  const ctx = {
    directory, dataDirectory: tempFolder("vocab-data-", temporary), signal: new AbortController().signal, events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown) { handlers.set(name, handler); return () => {}; },
    registerQuestionType: () => () => {}, registerProblemType: () => () => {}, registerInstructions: () => () => {}, registerTools: () => () => {},
  } as unknown as PluginBackendContext;
  activate(ctx);
  return async (word: unknown, locale = "zh-CN") => handlers.get("lookup-word")!({ locale, word });
}

test("runBuild writes dist/vocab and the backend serves lookup-word from it", async () => {
  const dist = await buildFixtureDist(temporary);
  assert.deepEqual(fs.readdirSync(path.join(dist, "vocab")).sort(), ["en-US.json", ...MANDARIN_FILES]);
  validateBuiltPackage(path.dirname(dist), dist);
  const lookup = backendAt(dist);
  const found = { status: "found", headword: "周末", band: 3, level: "HSK 3", pronunciation: "zhōumò", glosses: ["weekend"] };
  assert.deepEqual(await lookup("周末"), found);
  assert.deepEqual(await lookup(" 周末 "), found);
  assert.deepEqual(await lookup("瓶颈"), { status: "found", headword: "瓶颈", band: 7, level: "HSK 7-9", pronunciation: "píngjǐng", glosses: ["bottleneck"] });
  assert.deepEqual(await lookup("你好吗"), { status: "no-entry" });
  assert.deepEqual(await lookup("周末", "en-US"), { status: "no-entry" });
  await assert.rejects(Promise.resolve().then(() => lookup("   ")), /Expected a word\./);
  await assert.rejects(Promise.resolve().then(() => lookup(5)), /Expected a word\./);
});

test("missing, partial and damaged vocabulary data", async () => {
  const dist = await buildFixtureDist(temporary);
  const unreadable = { status: "unavailable", reason: "vocabulary data is unreadable" };
  assert.deepEqual(await backendAt(tempFolder("vocab-none-", temporary))("周末"), { status: "no-entry" });
  const partial = tempFolder("vocab-partial-", temporary);
  fs.cpSync(path.join(dist, "vocab"), path.join(partial, "vocab"), { recursive: true });
  fs.rmSync(path.join(partial, "vocab", "zh-CN-glosses.json"));
  assert.deepEqual(await backendAt(partial)("周末"), { status: "no-entry" });
  const truncated = tempFolder("vocab-trunc-", temporary);
  fs.cpSync(path.join(dist, "vocab"), path.join(truncated, "vocab"), { recursive: true });
  const rows = fs.readFileSync(path.join(truncated, "vocab", "zh-CN.json"), "utf8");
  fs.writeFileSync(path.join(truncated, "vocab", "zh-CN.json"), rows.slice(0, 20));
  assert.deepEqual(await backendAt(truncated)("周末"), unreadable);
  const invalid = tempFolder("vocab-invalid-", temporary);
  fs.cpSync(path.join(dist, "vocab"), path.join(invalid, "vocab"), { recursive: true });
  fs.writeFileSync(path.join(invalid, "vocab", "zh-CN-glosses.json"), "{nope");
  assert.deepEqual(await backendAt(invalid)("周末"), unreadable);
});
