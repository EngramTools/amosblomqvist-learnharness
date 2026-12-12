import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildEnglishVocab, ENGLISH_PINS } from "./english-vocab.mjs";
import { replaceFolder } from "./vocab-folder.mjs";

export { buildEnglishVocab, ENGLISH_PINS };
export const MANDARIN_PINS = {
  hsk: {
    name: "hsk3_words.json",
    url: "https://raw.githubusercontent.com/itsyujay/hsk3-vocabulary/15154d4eaecfe9e98dc7700f0d7ffd295c08480b/dist/hsk3_words.json",
    sha256: "9c0125b02eb2beefa41a2dc871ac29b44cb784c2b1b78b318323c1f7ed137d68",
  },
  cedict: {
    name: "cedict.json",
    url: "https://cdn.jsdelivr.net/npm/cedict-json@1.3.20251213/cedict.json",
    sha256: "dc89df06ab949a7da7d61de3531ebfa80366b02255e42ab04c1039de08ed6d08",
  },
};

const NOTICE = `CC-CEDICT glosses (zh-CN-glosses.json)

This file is derived from CC-CEDICT, a community-maintained Chinese-English dictionary
(https://cc-cedict.org), taken from the npm release cedict-json@1.3.20251213 (a dated
snapshot declared CC-BY-SA-4.0). It keeps only the entries whose simplified form is an
HSK headword in zh-CN.json.

This file is licensed under CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/).
The rest of the language-coach plugin stays licensed AGPL-3.0-only.
`;

const sha256 = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

function readCached(file, pin) {
  try {
    const bytes = fs.readFileSync(file);
    return sha256(bytes) === pin.sha256 ? bytes : undefined;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** A cached file is verified on every read; a stale one is discarded and fetched once more. */
export async function pinnedBytes(pin, cacheDirectory, fetchFile) {
  const file = path.join(cacheDirectory, pin.name);
  const cached = readCached(file, pin);
  if (cached) return cached;
  fs.rmSync(file, { force: true });
  const bytes = Buffer.from(await fetchFile(pin.url));
  const actual = sha256(bytes);
  if (actual !== pin.sha256) {
    throw new Error(`Downloaded ${pin.name} has the wrong checksum: expected sha256 ${pin.sha256}, got ${actual}.`);
  }
  fs.mkdirSync(cacheDirectory, { recursive: true });
  fs.writeFileSync(file, bytes);
  return bytes;
}

/** hsk3_words.json stores bands 1-6 as numbers and the top band as the string "7-9"; zh-CN.json stores it as 7. */
const LEVELS = new Map([[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], ["7-9", 7]]);

function levelOf(entry) {
  const level = LEVELS.get(entry.level);
  if (level === undefined) throw new Error(`hsk3_words.json: unexpected level ${JSON.stringify(entry.level)} for ${entry.hanzi}.`);
  return level;
}

/** One entry per distinct headword: lowest level, first pinyin, in first-seen order. */
function headwordTable(entries) {
  const table = new Map();
  for (const entry of entries) {
    const hanzi = entry.hanzi.normalize("NFC");
    const level = levelOf(entry);
    const known = table.get(hanzi);
    if (!known) table.set(hanzi, [hanzi, entry.pinyin.normalize("NFC"), level]);
    else if (level < known[2]) known[2] = level;
  }
  return [...table.values()];
}

/** "dou1" and "du:1" compare as "dou1"/"dv1"; spaces go, case stays so "Du1" never matches the reading du1. */
function readingKey(pinyin) {
  return pinyin.replace(/u:|ü/g, "v").replaceAll(" ", "");
}

/** 0 = the HSK reading, 1 = another lowercase reading, 2 = a capitalised proper noun; file order wins inside a band. */
function senseBand(entry, hskReading) {
  if (readingKey(entry.pinyin) === hskReading) return 0;
  return /^[a-z]/.test(entry.pinyin) ? 1 : 2;
}

function glossTable(cedict, hskEntries) {
  const headwords = new Set();
  const hskReading = new Map();
  for (const { hanzi, pinyin_numbered: numbered } of hskEntries) {
    const word = hanzi.normalize("NFC");
    if (!headwords.has(word)) hskReading.set(word, readingKey(numbered));
    headwords.add(word);
  }
  const readings = new Map();
  for (const entry of cedict) {
    const word = entry.simplified.normalize("NFC");
    if (!headwords.has(word)) continue;
    let list = readings.get(word);
    if (!list) readings.set(word, list = []);
    list.push(entry);
  }
  const glosses = {};
  for (const [word, entries] of readings) {
    const hsk = hskReading.get(word);
    // No CC-CEDICT reading matches the HSK reading: keep file order rather than guess.
    const matched = entries.some(entry => readingKey(entry.pinyin) === hsk);
    const ordered = !matched ? entries : entries
      .map(entry => ({ entry, band: senseBand(entry, hsk) }))
      .sort((a, b) => a.band - b.band)
      .map(sense => sense.entry);
    glosses[word] = ordered.flatMap(entry => entry.english);
  }
  return glosses;
}

function logCounts(table) {
  const counts = new Map();
  for (const [, , level] of table) counts.set(level, (counts.get(level) ?? 0) + 1);
  for (const level of [...counts.keys()].sort((a, b) => a - b)) {
    console.log(`HSK ${level === 7 ? "7-9" : level}: ${counts.get(level)} headwords`);
  }
}

export async function buildMandarinVocab({ cacheDirectory, outputDirectory, fetchFile, pins = MANDARIN_PINS }) {
  const hskBytes = await pinnedBytes(pins.hsk, cacheDirectory, fetchFile);
  const cedictBytes = await pinnedBytes(pins.cedict, cacheDirectory, fetchFile);
  const hskEntries = JSON.parse(hskBytes.toString("utf8"));
  const table = headwordTable(hskEntries);
  const glosses = glossTable(JSON.parse(cedictBytes.toString("utf8")), hskEntries);
  logCounts(table);
  await stageAndSwap(outputDirectory, temporary => {
    fs.writeFileSync(path.join(temporary, "zh-CN.json"), JSON.stringify(table));
    fs.writeFileSync(path.join(temporary, "zh-CN-glosses.json"), JSON.stringify(glosses));
    fs.writeFileSync(path.join(temporary, "zh-CN-glosses.NOTICE.txt"), NOTICE);
  });
}


/** One publication for both languages: every language stages into the same folder, which is swapped in once. */
export async function buildVocab({ cacheDirectory, outputDirectory, fetchFile, pins = MANDARIN_PINS, englishPins = ENGLISH_PINS }) {
  const temporary = `${outputDirectory}.tmp-${process.pid}`;
  fs.rmSync(temporary, { recursive: true, force: true });
  fs.mkdirSync(temporary, { recursive: true });
  try {
    await stageMandarin({ cacheDirectory, fetchFile, pins }, temporary);
    await buildEnglishVocab({ cacheDirectory, fetchFile, pins: englishPins, pinnedBytes, stagingDirectory: temporary });
    replaceFolder(temporary, outputDirectory);
  } catch (error) {
    fs.rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

async function stageMandarin({ cacheDirectory, fetchFile, pins }, temporary) {
  const hskBytes = await pinnedBytes(pins.hsk, cacheDirectory, fetchFile);
  const cedictBytes = await pinnedBytes(pins.cedict, cacheDirectory, fetchFile);
  const hskEntries = JSON.parse(hskBytes.toString("utf8"));
  const table = headwordTable(hskEntries);
  const glosses = glossTable(JSON.parse(cedictBytes.toString("utf8")), hskEntries);
  logCounts(table);
  fs.writeFileSync(path.join(temporary, "zh-CN.json"), JSON.stringify(table));
  fs.writeFileSync(path.join(temporary, "zh-CN-glosses.json"), JSON.stringify(glosses));
  fs.writeFileSync(path.join(temporary, "zh-CN-glosses.NOTICE.txt"), NOTICE);
}

async function stageAndSwap(outputDirectory, stage) {
  const temporary = `${outputDirectory}.tmp-${process.pid}`;
  fs.rmSync(temporary, { recursive: true, force: true });
  fs.mkdirSync(temporary, { recursive: true });
  try {
    stage(temporary);
    replaceFolder(temporary, outputDirectory);
  } catch (error) {
    fs.rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}
