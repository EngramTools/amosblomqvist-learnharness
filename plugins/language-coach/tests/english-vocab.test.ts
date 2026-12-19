import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-ignore untyped repo script
import { validateBuiltPackage } from "../../../scripts/plugin-dist-validate.mjs";
import { runBuild } from "../scripts/build.mjs";
import { buildEnglishTable, buildEnglishVocab, ENGLISH_PINS, parseEcdict, readCefrWorkbook } from "../scripts/english-vocab.mjs";
import { activate } from "../src/backend.ts";
import { buildFixtureDist, fixtureFetch, fixturePins, tempFolder } from "./support/vocab-fixture.ts";
import type { PluginBackendContext } from "learnharness-plugin-api";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });

const read = (directory: string, name: string) => JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"));

async function build(extra: { cacheDirectory?: string; outputDirectory?: string; stagingDirectory?: string; fetchFile?: typeof fixtureFetch; pins?: typeof fixturePins } = {}) {
  const root = tempFolder("vocab-en-", temporary);
  const options = { cacheDirectory: path.join(root, "cache"), outputDirectory: path.join(root, "vocab"), fetchFile: fixtureFetch, pins: fixturePins, ...extra };
  await buildEnglishVocab(options);
  return options;
}

const WRONG_BYTES = new TextEncoder().encode("wrong bytes");
const WRONG_SHA256 = crypto.createHash("sha256").update(WRONG_BYTES).digest("hex");

test("ENGLISH_PINS holds the two sha256 values recorded on 2026-12-10", () => {
  // @ts-expect-error pins expose only the declared downloads, never arbitrary properties.
  const absent: undefined = ENGLISH_PINS.notARealPin;
  assert.equal(absent, undefined);
  assert.deepEqual(ENGLISH_PINS.cefrj.sha256, "c837d2c00ab8954ed8db48e79afd8ef37099570295fec36950dbf9322303a37a");
  assert.deepEqual(ENGLISH_PINS.ecdict.sha256, "d1ecbdf9ee2b920afb6f430ca6b6bb9f559588cf0dff86e04bd255f9390843cc");
});

test("builds en-US.json with lowest bands, alias variants, forms, phonetics and capped glosses", async () => {
  const { outputDirectory } = await build();
  assert.deepEqual(fs.readdirSync(outputDirectory), ["en-US.json"]);
  const table = read(outputDirectory, "en-US.json");
  const entries = table.entries as [string, number, string, string[]][];
  const find = (headword: string) => entries.find(entry => entry[0] === headword);
  // "go" sits at A1 (verb) and B1 (noun): the lowest band wins.
  assert.deepEqual(find("go")?.[1], 1);
  // "a.m./A.M./am/AM" stores the first variant as headword, preserving "a.m.".
  assert.deepEqual(find("a.m.")?.[0], "a.m.");
  // A two-word headword can never match a single token and is dropped.
  assert.equal(find("ice cream"), undefined);
  assert.ok(fs.readFileSync(path.join(outputDirectory, "en-US.json"), "utf8").includes('"am"'));
  // The pinned phonetics: ә → ə, apostrophe → ˈ, secondary-stress comma kept.
  assert.deepEqual(find("ability")?.[2], "əˈbiliti");
  assert.deepEqual(find("opposition")?.[2], "ˌɒpəˈziʃn");
  // Glosses cap at 3 senses; the later "cat-" prefix row never replaces the word "cat".
  assert.deepEqual(find("cat")?.[3], ["猫", "猫科动物", "恶毒的女人"]);
  // The later abbreviation row "But." never replaces the word "but".
  assert.deepEqual(find("but"), ["but", 1, "bʌt", ["但是；然而", "除了"]]);
  // A headword missing from ECDICT keeps its level with an empty phonetic and gloss.
  assert.deepEqual(find("dolphin"), ["dolphin", 2, "", []]);
});

for (const key of ["cefrj", "ecdict"] as const) {
  test(`wrong ${key} bytes reject with both hashes and write nothing`, async () => {
    const root = tempFolder(`vocab-en-wrong-${key}-`, temporary);
    const outputDirectory = path.join(root, "vocab");
    const pins = { ...fixturePins, [key]: { ...fixturePins[key], sha256: WRONG_SHA256 } };
    await assert.rejects(
      buildEnglishVocab({ cacheDirectory: path.join(root, "cache"), outputDirectory, fetchFile: fixtureFetch, pins: pins as typeof fixturePins }),
      (error: unknown) => {
        assert.match((error as Error).message, new RegExp(fixturePins[key].name));
        assert.match((error as Error).message, new RegExp(WRONG_SHA256));
        assert.match((error as Error).message, new RegExp(fixturePins[key].sha256));
        return true;
      },
    );
    assert.equal(fs.existsSync(outputDirectory), false);
  });
}

function backendAt(directory: string) {
  const handlers = new Map<string, (input: unknown) => unknown>();
  const ctx = {
    directory, dataDirectory: tempFolder("vocab-en-data-", temporary), signal: new AbortController().signal, events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown) { handlers.set(name, handler); return () => {}; },
    registerQuestionType: () => () => {}, registerProblemType: () => () => {}, registerInstructions: () => () => {}, registerTools: () => () => {},
  } as unknown as PluginBackendContext;
  activate(ctx);
  return async (word: unknown, locale = "en-US") => handlers.get("lookup-word")!({ locale, word });
}

test("runBuild publishes both languages together and the backend serves en-US lookups", async () => {
  const dist = await buildFixtureDist(temporary);
  assert.deepEqual(fs.readdirSync(path.join(dist, "vocab")).sort(),
    ["en-US.json", "zh-CN-glosses.NOTICE.txt", "zh-CN-glosses.json", "zh-CN.json"]);
  validateBuiltPackage(path.dirname(dist), dist);
  const lookup = backendAt(dist);
  assert.deepEqual(await lookup("went"), {
    status: "found", headword: "go", form: "went", band: 1, level: "A1", pronunciation: "gou", glosses: ["去；前往；进行", "移动；行驶", "变得"],
  });
  assert.deepEqual(await lookup(" 周末 ", "zh-CN"), { status: "found", headword: "周末", band: 3, level: "HSK 3", pronunciation: "zhōumò", glosses: ["weekend"] });
  const builtBackend = fs.readFileSync(path.join(dist, "backend.cjs"), "utf8");
  const assets = fs.existsSync(path.join(dist, "assets"))
    ? fs.readdirSync(path.join(dist, "assets")).map(name => fs.readFileSync(path.join(dist, "assets", name), "utf8")).join("")
    : "";
  const builtMain = fs.readFileSync(path.join(dist, "main.js"), "utf8") + assets;
  for (const [bundle, names] of [[builtBackend, ["CEFRJ_wordlist_ver1.6.zip", "ecdict.csv"]] as const, [builtMain, ["CEFRJ_wordlist_ver1.6.zip", "ecdict.csv"]] as const]) {
    for (const name of names) assert.ok(!bundle.includes(name), `${name} leaked into a bundle`);
    for (const reader of ["inflateRawSync", "sharedStrings"]) assert.ok(!bundle.includes(reader), `${reader} leaked into a bundle`);
  }
});

test("a wrong English download makes runBuild reject and leaves no vocab folder in dist", async () => {
  const root = tempFolder("vocab-en-runbuild-", temporary);
  const distDirectory = path.join(root, "dist");
  const common = { distDirectory, cacheDirectory: path.join(root, "cache"), pins: fixturePins, englishPins: fixturePins, fetchFile: fixtureFetch };
  await runBuild(common);
  const wrongEnglish = { ...fixturePins, ecdict: { ...fixturePins.ecdict, sha256: WRONG_SHA256 } };
  await assert.rejects(
    runBuild({ ...common, englishPins: wrongEnglish, cacheDirectory: path.join(root, "cold") }),
    (error: unknown) => {
      assert.match((error as Error).message, /checksum/);
      assert.match((error as Error).message, new RegExp(fixturePins.ecdict.name));
      return true;
    },
  );
  // The failed rebuild leaves the previous dist intact.
  assert.deepEqual(fs.readdirSync(path.join(distDirectory, "vocab")).sort(),
    ["en-US.json", "zh-CN-glosses.NOTICE.txt", "zh-CN-glosses.json", "zh-CN.json"]);
  // A first build that fails publishes nothing: no zh-CN files without en-US.
  const fresh = path.join(root, "fresh-dist");
  await assert.rejects(runBuild({ ...common, distDirectory: fresh, englishPins: wrongEnglish }), /checksum/);
  assert.equal(fs.existsSync(fresh), false);
});

test("the backend normalises surfaces and keeps headword-over-alias-over-form precedence", async () => {
  const dist = await buildFixtureDist(temporary);
  const lookup = backendAt(dist);
  for (const surface of [" Went, ", "WENT", "went"]) {
    assert.deepEqual(await lookup(surface), {
      status: "found", headword: "go", form: "went", band: 1, level: "A1", pronunciation: "gou", glosses: ["去；前往；进行", "移动；行驶", "变得"],
    }, surface);
  }
  for (const surface of ["go", "a.m.", "AM"]) {
    const found = await lookup(surface) as { status: string; headword: string; form?: string };
    assert.equal(found.headword, surface === "go" ? "go" : "a.m.");
    assert.equal(found.status, "found", surface);
    assert.equal("form" in found, false, surface);
  }
  // "left" is a headword itself, even though it is also a form of "leave".
  assert.deepEqual(await lookup("left"), { status: "found", headword: "left", band: 2, level: "A2", pronunciation: "left", glosses: ["左；左边", "向左"] });
  assert.deepEqual(await lookup("ice cream"), { status: "no-entry" });
  assert.deepEqual(await lookup("zzyzx"), { status: "no-entry" });
  await assert.rejects(Promise.resolve().then(() => lookup("   ")), /Expected a word\./);
});

test("a missing or malformed en-US.json only affects en-US", async () => {
  const dist = await buildFixtureDist(temporary);
  const zhFound = { status: "found", headword: "周末", band: 3, level: "HSK 3", pronunciation: "zhōumò", glosses: ["weekend"] };
  assert.deepEqual(await backendAt(tempFolder("vocab-en-none-", temporary))("went"), { status: "no-entry" });
  const none = tempFolder("vocab-en-none2-", temporary);
  // A folder with no vocab data at all is empty for both languages.
  assert.deepEqual(await backendAt(none)("周末", "zh-CN"), { status: "no-entry" });
  const partial = tempFolder("vocab-en-partial-", temporary);
  fs.cpSync(path.join(dist, "vocab"), path.join(partial, "vocab"), { recursive: true });
  fs.rmSync(path.join(partial, "vocab", "en-US.json"));
  assert.deepEqual(await backendAt(partial)("went"), { status: "no-entry" });
  assert.deepEqual(await backendAt(partial)("周末", "zh-CN"), { status: "found", headword: "周末", band: 3, level: "HSK 3", pronunciation: "zhōumò", glosses: ["weekend"] });
  const truncated = tempFolder("vocab-en-trunc-", temporary);
  fs.cpSync(path.join(dist, "vocab"), path.join(truncated, "vocab"), { recursive: true });
  const rows = fs.readFileSync(path.join(truncated, "vocab", "en-US.json"), "utf8");
  fs.writeFileSync(path.join(truncated, "vocab", "en-US.json"), rows.slice(0, 20));
  assert.deepEqual(await backendAt(truncated)("went"), { status: "unavailable", reason: "vocabulary data is unreadable" });
  assert.deepEqual(await backendAt(truncated)("周末", "zh-CN").then(r => (r as { status: string }).status), "found");
});

test("the workbook reader finds the ALL sheet through the relationships, whatever its file name", () => {
  const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "vocab");
  const rows = readCefrWorkbook(fs.readFileSync(path.join(fixtures, "cefrj.xlsx")));
  const headwords = rows.map(([cell]) => cell);
  assert.ok(headwords.includes("go") && headwords.includes("a.m./A.M./am/AM"));
  assert.ok(!headwords.some(cell => cell.startsWith("headword")), "header row included");
  // The furigana run (<rPh>) on "go" is not part of the cell text.
  assert.deepEqual(rows.filter(([cell]) => cell.startsWith("go")), [["go", "A1"], ["go", "B1"]]);
});

import { parseHTML } from "linkedom";
import type { PluginFrontendContext, PluginQuestionRenderer } from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { activate as activateFrontend } from "../src/main.ts";
import { stubSpeechServer } from "./support/http-stub.ts";

const AUDIO = Buffer.from("RIFFfake-audio");

/** Polls until the condition holds, so a busy host only slows the test down; fails after a bounded wait. */
async function waitFor(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** The full stack on the fixture dist: a real backend and the read-aloud renderer, no stubbed sender. */
async function setupFrontend(directory: string) {
  const stub = await stubSpeechServer((_request, response) => {
    response.writeHead(200, { "content-type": "audio/mpeg" });
    response.end(AUDIO);
  });
  const handlers = new Map<string, (input: unknown) => unknown>();
  const ctx = {
    directory, dataDirectory: tempFolder("vocab-en-frontend-data-", temporary), signal: new AbortController().signal, events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown) { handlers.set(name, handler); return () => {}; },
    registerQuestionType: () => () => {}, registerProblemType: () => () => {}, registerInstructions: () => () => {}, registerTools: () => () => {},
  } as unknown as PluginBackendContext;
  activateBackend(ctx, { referenceTts: { endpointBase: stub.host } });
  const call = async (name: string, input?: unknown) => handlers.get(name)!(input);
  await call("save-settings", { key: "azure-key", region: "westus", targetLanguage: "en-US", firstLanguage: "zh" });
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  let renderer: PluginQuestionRenderer | undefined;
  const played: string[] = [];
  activateFrontend({
    ui: {}, call,
    onNotification: () => () => {},
    registerQuestionRenderer(value: PluginQuestionRenderer) { if (value.id === "read-aloud") renderer = value; return () => {}; },
    registerProblemRenderer: () => () => {},
    registerSettings: () => () => {},
    registerAction: () => () => {},
    placeAction: () => () => {},
    registerView: () => () => {},
  } as unknown as PluginFrontendContext, { playAudio: async source => { played.push(source); } });
  const container = document.createElement("div");
  document.body.append(container);
  const view = new AbortController();
  const cleanup = renderer!.mountAnswered!(container, {
    input: { question: "Read", type: "check", nodeId: "n", payload: { text: "went home zzyzx ability shadow", language: "en-US" } },
    grading: { result: { status: "ok", version: 1, words: [
      { word: "went", score: 90 }, { word: "home", score: 80 }, { word: "zzyzx", score: 70, noDictionaryPronunciation: true }, { word: "ability", score: 85 }, { word: "shadow", score: 82 },
    ] } }, signal: view.signal,
  } as never) as () => void;
  const tap = async (word: string) => {
    (container.querySelector(`button[data-word="${word}"]`) as HTMLElement).click();
    const card = () => container.querySelector(".lh-coach-word-card");
    await waitFor(() => !card() || card()!.childElementCount > 0, `the ${word} card to settle`);
  };
  return { container, stub, played, tap, cleanup, view };
}

test("an en-US tap card shows the form arrow, level, pronunciation, gloss and Play", async () => {
  const dist = await buildFixtureDist(temporary);
  const { container, stub, played, tap } = await setupFrontend(dist);
  try {
    await tap("went");
    const text = () => container.textContent ?? "";
    assert.ok(text().includes("went → go"), text());
    assert.ok(text().includes("A1"), text());
    assert.ok(text().includes("gou"), text());
    assert.ok(text().includes("去；前往；进行"), text());
    assert.ok(container.querySelector(".lh-coach-word-card__play"), "Play button missing");
    (container.querySelector(".lh-coach-word-card__play") as HTMLElement).click();
    await waitFor(() => played.length === 1 && !(container.querySelector(".lh-coach-word-card__play") as HTMLButtonElement).disabled, "playback to finish");
    assert.equal(stub.requests.length, 1);
    // A word with no entry: the card says so and has no Play button.
    await tap("zzyzx");
    assert.ok(text().includes("no dictionary entry"), text());
    assert.equal(container.querySelector(".lh-coach-word-card__play"), null);
    // A headword whose ECDICT gloss is empty shows "no Chinese gloss" and still plays.
    await tap("shadow");
    assert.ok(text().includes("shadow"), text());
    assert.ok(text().includes("no Chinese gloss"), text());
    assert.ok(container.querySelector(".lh-coach-word-card__play"), "Play stays for an empty gloss");
  } finally { await stub.close(); }
});

// Build ZIP bytes in memory so archive edge cases need no additional fixture files.
function zip(entries: [string, Buffer][], descriptor = false): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, bytes] of entries) {
    const filename = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(descriptor ? 8 : 0, 6);
    header.writeUInt32LE(descriptor ? 0 : bytes.length, 18);
    header.writeUInt32LE(descriptor ? 0 : bytes.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(descriptor ? 8 : 0, 8);
    record.writeUInt32LE(bytes.length, 20);
    record.writeUInt32LE(bytes.length, 24);
    record.writeUInt16LE(filename.length, 28);
    record.writeUInt32LE(offset, 42);
    const tail = Buffer.alloc(descriptor ? 16 : 0);
    if (descriptor) {
      tail.writeUInt32LE(0x08074b50);
      tail.writeUInt32LE(bytes.length, 8);
      tail.writeUInt32LE(bytes.length, 12);
    }
    local.push(header, filename, bytes, tail);
    central.push(record, filename);
    offset += header.length + filename.length + bytes.length + tail.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function workbook(cells: string, descriptor = false): Buffer {
  return zip([
    ["xl/workbook.xml", Buffer.from('<workbook><sheet name="ALL" r:id="r1"/></workbook>')],
    ["xl/_rels/workbook.xml.rels", Buffer.from('<Relationships><Relationship Id="r1" Target="worksheets/all.xml"/></Relationships>')],
    ["xl/sharedStrings.xml", Buffer.from('<sst><si><t>go</t></si><si><t>A1</t></si></sst>')],
    ["xl/worksheets/all.xml", Buffer.from(`<worksheet><row r="2">${cells}</row><row r="3"/></worksheet>`)],
  ], descriptor);
}
const CELLS = '<c r="A2" t="s"><v>0</v></c><c r="B2" s="1"/><c r="C2" t="s"><v>1</v></c>';

test("data-descriptor ZIP entries use central-directory sizes", () => {
  assert.deepEqual(readCefrWorkbook(workbook(CELLS.replace('<c r="B2" s="1"/>', '<c r="B2"><v>verb</v></c>'), true)), [["go", "A1"]]);
});

test("styled empty and omitted B cells preserve column C", () => {
  for (const cells of [CELLS, CELLS.replace('<c r="B2" s="1"/>', '')]) {
    assert.deepEqual(readCefrWorkbook(workbook(cells)), [["go", "A1"]]);
  }
});

test("buildEnglishVocab unwraps the downloaded ZIP's single workbook", async () => {
  const inner = Buffer.from(await fixtureFetch(fixturePins.cefrj.url));
  const bytes = zip([["download/wordlist.xlsx", inner], ["README.txt", Buffer.from("source notice")]]);
  const pins = { ...fixturePins, cefrj: { ...fixturePins.cefrj, sha256: crypto.createHash("sha256").update(bytes).digest("hex") } };
  const { outputDirectory } = await build({ pins, fetchFile: async url => url === pins.cefrj.url ? bytes : fixtureFetch(url) });
  assert.ok(read(outputDirectory, "en-US.json").entries.some(([word]: [string]) => word === "go"));
});

test("later variants supply dictionary data and missing dictionary rows retain aliases", () => {
  const table = buildEnglishTable([["colour/color", "A2"], ["dolphin/porpoise", "A2"]],
    parseEcdict("word,phonetic,translation,exchange\ncolor,IPA,颜色,s:colors\n"));
  assert.deepEqual(table.json, [["colour", 2, "IPA", ["颜色"]], ["dolphin", 2, "", []]]);
  assert.deepEqual(table.aliases.get("color"), { headword: "colour", band: 2 });
  assert.deepEqual(table.aliases.get("porpoise"), { headword: "dolphin", band: 2 });
  assert.deepEqual(table.inflections.get("colors"), { headword: "colour", band: 2 });
});

test("dangling English targets and invalid bands are unreadable while Mandarin resolves", async () => {
  const dist = await buildFixtureDist(temporary);
  const file = path.join(dist, "vocab", "en-US.json");
  const original = read(path.dirname(file), "en-US.json");
  for (const key of ["aliases", "inflections"]) {
    for (const target of [{ headword: "missing", band: 1 }, { headword: "go", band: 0 }, { headword: "go", band: 5 }, { headword: "go", band: 2 }]) {
      fs.writeFileSync(file, JSON.stringify({ ...original, [key]: [["broken", target]] }));
      const lookup = backendAt(dist);
      assert.deepEqual(await lookup("broken"), { status: "unavailable", reason: "vocabulary data is unreadable" });
      assert.equal((await lookup("周末", "zh-CN") as { status: string }).status, "found");
    }
  }
});

test("vocab-build exports the English builder and uses default English pins", async () => {
  const exports = await import("../scripts/vocab-build.mjs");
  assert.equal(exports.buildEnglishVocab, buildEnglishVocab);
  assert.equal(exports.ENGLISH_PINS, ENGLISH_PINS);
  const root = tempFolder("vocab-default-pins-", temporary);
  await assert.rejects(exports.buildVocab({
    cacheDirectory: path.join(root, "cache"), outputDirectory: path.join(root, "vocab"), pins: fixturePins,
    fetchFile: async url => {
      if (url === ENGLISH_PINS.cefrj.url) throw new Error("default English pin reached");
      return fixtureFetch(url);
    },
  }), /default English pin reached/);
});

test("README attributes English columns to their sources", () => {
  const text = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(text, /headwords, alias variants and CEFR-J levels/);
  assert.match(text, /pronunciation, Chinese-gloss and inflected-form/);
});

test("duplicate ECDICT rows retain every headword inflection", () => {
  const table = buildEnglishTable([["go", "A1"]], parseEcdict("word,phonetic,translation,exchange\ngo,,,p:went\ngo,,,d:gone\n"));
  for (const form of ["went", "gone"]) assert.deepEqual(table.inflections.get(form), { headword: "go", band: 1 });
});

test("the ECDICT row spelled exactly as the variant wins, then file order; punctuated rows never match", () => {
  const csv = [
    "word,phonetic,translation,exchange",
    'i,ai,"字母 I",', 'I,ai,"我",', 'i.,,"[医] 不旋光的",',
    'In,,"[化] 铟",', 'in,in,"在……里",', 'in.,,"[医] 英寸",',
    'March,mɑːtʃ,"三月",', 'MARCH,,"行军",', 'march.,,"[医] 行军",',
  ].join("\n");
  const table = buildEnglishTable([["I", "A1"], ["in", "A1"], ["march", "A2"]], parseEcdict(csv));
  assert.deepEqual(table.json, [["I", 1, "ai", ["我"]], ["in", 1, "in", ["在……里"]], ["march", 2, "mɑːtʃ", ["三月"]]]);
});

test("the headword is the first variant that survives the space filter", () => {
  assert.deepEqual(buildEnglishTable([["modal verb/modal", "B1"]], []).json, [["modal", 3, "", []]]);
});

test("ECDICT glosses split literal CRLF sense separators", () => {
  const [row] = parseEcdict("word,translation\na,x\\r\\ny\n");
  assert.ok(row);
  assert.deepEqual(row.glosses, ["x", "y"]);
});

test("later headword rows retain variant aliases at the lowest band", () => {
  const table = buildEnglishTable([["email", "A2"], ["email/e-mail", "A1"]], []);
  assert.deepEqual(table.json, [["email", 1, "", []]]);
  assert.deepEqual(table.aliases.get("e-mail"), { headword: "email", band: 1 });
});

test("punctuated ECDICT rows cannot win a case-insensitive match", () => {
  const rows = parseEcdict("word,translation\ndog.,punctuated\ndog,animal\n");
  assert.deepEqual(buildEnglishTable([["Dog", "A1"]], rows).json, [["Dog", 1, "", ["animal"]]]);
});
