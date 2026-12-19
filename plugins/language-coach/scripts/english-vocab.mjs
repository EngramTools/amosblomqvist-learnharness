import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { stageAndSwap } from "./vocab-folder.mjs";
import { parseCsv } from "./vocab-csv.mjs";

/** Pinned downloads for the English word data; sha256 values were computed from the downloads on 2026-12-10. */
export const ENGLISH_PINS = {
  cefrj: {
    name: "CEFRJ_wordlist_ver1.6.zip",
    url: "https://www.cefr-j.org/data/CEFRJ_wordlist_ver1.6.zip",
    sha256: "c837d2c00ab8954ed8db48e79afd8ef37099570295fec36950dbf9322303a37a",
  },
  ecdict: {
    name: "ecdict.csv",
    url: "https://raw.githubusercontent.com/skywind3000/ECDICT/39cfb9672c0906b63569e0453c2e6abfb9ab182a/ecdict.csv",
    sha256: "d1ecbdf9ee2b920afb6f430ca6b6bb9f559588cf0dff86e04bd255f9390843cc",
  },
};

const LEVEL_NAMES = ["", "A1", "A2", "B1", "B2"];
/** Inflected forms in the ECDICT exchange column: past, past participle, -ing, third person, plural, comparative, superlative. */
const FORM_KEYS = ["p", "d", "i", "3", "s", "r", "t"];

/** The case-folded spelling ECDICT rows and CEFR-J variants are matched on; punctuation stays, so "cat-" never matches "cat". */
function matchKey(surface) {
  return surface.normalize("NFC").toLowerCase().replaceAll("’", "'");
}

/** The same normalisation a lookup applies to a surface, so stored and looked-up keys always agree. */
export function normalizeSurface(surface) {
  return matchKey(surface).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function unzip(buffer) {
  const files = new Map();
  // Central-directory sizes remain authoritative when local headers use data descriptors.
  let end = buffer.length - 22;
  while (end >= Math.max(0, buffer.length - 65557)
    && (buffer.readUInt32LE(end) !== 0x06054b50 || end + 22 + buffer.readUInt16LE(end + 20) !== buffer.length)) end--;
  if (end < Math.max(0, buffer.length - 65557)) throw new Error("The CEFR-J download lacks a zip central directory.");
  let offset = buffer.readUInt32LE(end + 16);
  const directoryEnd = offset + buffer.readUInt32LE(end + 12);
  while (offset < directoryEnd) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("Invalid CEFR-J zip directory entry.");
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error("Invalid CEFR-J zip local header.");
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (!(flags & 0x1) && method !== 99) {
      if (method !== 0 && method !== 8) throw new Error(`Unsupported CEFR-J zip method ${method}.`);
      if (dataStart + compressedSize > buffer.length) throw new Error("Truncated CEFR-J zip entry.");
      const raw = buffer.subarray(dataStart, dataStart + compressedSize);
      files.set(name, method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw));
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (files.size === 0) throw new Error("The CEFR-J download holds no readable zip entries.");
  return files;
}

function xmlText(escaped) {
  return escaped.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"')
    .replaceAll(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replaceAll(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}

function relationshipTargets(workbookDirectory, files) {
  const rels = files.get(`${workbookDirectory}/_rels/workbook.xml.rels`);
  if (!rels) throw new Error("The CEFR-J workbook lacks its relationship part.");
  const targets = new Map();
  for (const rel of String(rels).matchAll(/<Relationship\b[^>]*>/g)) {
    const id = rel[0].match(/\bId="([^"]+)"/)?.[1];
    const target = rel[0].match(/\bTarget="([^"]+)"/)?.[1];
    if (id && target) targets.set(id, target);
  }
  return targets;
}

/** Finds the named sheet through workbook.xml and its relationships, never by position or file name. */
function sheetXmlByName(files, sheetName) {
  const workbookDirectory = [...files.keys()].find(name => name.endsWith("/workbook.xml"))?.slice(0, -"/workbook.xml".length) ?? "";
  const workbook = String(files.get(`${workbookDirectory}/workbook.xml`) ?? "");
  const rels = relationshipTargets(workbookDirectory, files);
  for (const sheet of String(workbook).matchAll(/<sheet\b[^>]*>/g)) {
    const tag = sheet[0];
    if (tag.match(/\bname="([^"]+)"/)?.[1] !== sheetName) continue;
    const id = tag.match(/\br:id="([^"]+)"/)?.[1];
    const target = id && rels.get(id);
    if (!target) throw new Error(`The CEFR-J workbook sheet "${sheetName}" has no relationship target.`);
    const part = target.startsWith("/") ? target.slice(1) : `${workbookDirectory}/${target}`;
    const xml = files.get(part.replace(/[/\\]+/g, "/"));
    if (!xml) throw new Error(`The CEFR-J workbook lacks the part for sheet "${sheetName}".`);
    return String(xml);
  }
  throw new Error(`The CEFR-J workbook has no sheet named "${sheetName}".`);
}

/** Phonetic runs (<rPh>, <phoneticPr>) hold furigana whose <t> text is not part of the cell value. */
function sharedStrings(files) {
  const part = [...files.keys()].find(name => name.endsWith("/sharedStrings.xml"));
  if (!part) return [];
  return [...String(files.get(part)).matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)]
    .map(([, item]) => item.replace(/<rPh\b[\s\S]*?<\/rPh>|<phoneticPr\b[^>]*>/g, ""))
    .map(item => xmlText([...item.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(([, t]) => t).join("")));
}

function cellValue(cell, shared, row) {
  const reference = cell.match(/\br="([A-Z]+)(\d+)"/);
  if (!reference || reference[2] !== String(row)) return undefined;
  const value = cell.match(/<v>([^<]*)<\/v>/)?.[1];
  if (value === undefined) return "";
  return cell.includes('t="s"') ? shared[Number(value)] ?? "" : value;
}

function sheetRows(xml, shared) {
  const rows = [];
  for (const rowXml of String(xml).matchAll(/<row\b[^>]*\/>|<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const number = Number(rowXml[0].match(/\br="(\d+)"/)?.[1] ?? rows.length + 1);
    const values = {};
    for (const [cell] of (rowXml[1] ?? "").matchAll(/<c\b[^>]*\/>|<c\b[^>]*>[\s\S]*?<\/c>/g)) {
      const column = cell.match(/\br="([A-Z]+)\d+"/)?.[1];
      if (column) values[column] = cellValue(cell, shared, number);
    }
    rows.push({ number, values });
  }
  return rows;
}

/** The "ALL" sheet as rows of strings: A headword, B pos, C CEFR, the rest ignored. */
export function readCefrWorkbook(buffer) {
  let files = unzip(Buffer.from(buffer));
  if (![...files.keys()].some(name => name.endsWith("/workbook.xml"))) {
    const workbooks = [...files].filter(([name]) => /\.xlsx$/i.test(name));
    if (workbooks.length !== 1) throw new Error("The CEFR-J archive must contain a single .xlsx workbook.");
    files = unzip(workbooks[0][1]);
  }
  const shared = sharedStrings(files);
  const rows = sheetRows(sheetXmlByName(files, "ALL"), shared).filter(({ number }) => number > 1);
  return rows.map(({ values }) => [values.A ?? "", values.C ?? ""]).filter(([headword]) => headword !== "");
}

function bandOf(level) {
  const band = LEVEL_NAMES.indexOf(level);
  if (band <= 0) throw new Error(`CEFR-J: unexpected level ${JSON.stringify(level)}.`);
  return band;
}

/** "a.m./A.M./am/AM" becomes variants of one row, each kept as written and as its lookup key;
 *  a variant with a space can never match a single token. */
function variantsOf(cell) {
  return cell.split("/").map(text => text.normalize("NFC").trim())
    .map(text => ({ text, key: normalizeSurface(text) }))
    .filter(({ text, key }) => key !== "" && !/\s/u.test(text));
}

function formsOf(exchange) {
  const forms = [];
  for (const entry of exchange.split("/")) {
    const colon = entry.indexOf(":");
    if (colon === -1 || !FORM_KEYS.includes(entry.slice(0, colon))) continue;
    const form = normalizeSurface(entry.slice(colon + 1));
    if (form) forms.push(form);
  }
  return forms;
}

/** The pinned file writes the stress mark as an apostrophe and ә (U+04D9); the card shows ə and ˈ. */
function phoneticOf(raw) {
  return raw.normalize("NFC").replaceAll("ә", "ə").replaceAll("'", "ˈ");
}

function glossesOf(translation) {
  return translation.split(/(?:\\r)?\\n/).map(sense => sense.trim()).filter(sense => sense !== "").slice(0, 3);
}

/** ECDICT rows reduced to what the build uses; the file itself is read at build time only and never shipped. */
export function parseEcdict(csv) {
  return parseCsv(csv).map(row => ({
    word: (row.word ?? "").normalize("NFC"),
    phonetic: phoneticOf(row.phonetic ?? ""),
    glosses: glossesOf(row.translation ?? ""),
    forms: formsOf(row.exchange ?? ""),
  })).filter(row => normalizeSurface(row.word) !== "");
}

/** ECDICT rows grouped by case-folded word, in file order, for the words some variant can match. */
function rowsByWord(ecdictRows, entries) {
  const wanted = new Set(entries.flatMap(({ variants }) => variants.map(({ text }) => matchKey(text))));
  const rows = new Map();
  for (const row of ecdictRows) {
    const word = matchKey(row.word);
    if (!wanted.has(word)) continue;
    if (!rows.has(word)) rows.set(word, []);
    rows.get(word).push(row);
  }
  return rows;
}

/** The row spelled exactly as the variant wins; otherwise the first case-insensitive match in file order. */
function rowFor(text, dictionary) {
  const matches = dictionary.get(matchKey(text)) ?? [];
  return matches.find(row => row.word === text) ?? matches[0];
}

/** The lower band wins a shared alias or form; on a tie the first claim stays. */
function claim(map, surface, headword, band) {
  if (band < (map.get(surface)?.band ?? Infinity)) map.set(surface, { headword, band });
}

/** Merge every CEFR-J row's variants while keeping the first headword and lowest band. */
function mergeHeadwordRows(rows) {
  const bands = new Map();
  const byKey = new Map();
  for (const [cell, level] of rows) {
    const variants = variantsOf(cell);
    if (variants.length === 0) continue;
    const { text: headword, key } = variants[0];
    const band = bandOf(level);
    bands.set(key, Math.min(band, bands.get(key) ?? Infinity));
    const existing = byKey.get(key);
    if (existing) existing.variants.push(...variants);
    else byKey.set(key, { key, headword, variants });
  }
  return { bands, entries: [...byKey.values()] };
}

/** Every matching headword row contributes forms, even when another row supplies the card. */
function claimHeadwordForms(dictionary, entries, bands, formBands) {
  const owners = new Map(entries.map(entry => [matchKey(entry.headword), entry]));
  for (const [word, matches] of dictionary) {
    const owner = owners.get(word);
    if (!owner) continue;
    for (const row of matches) for (const form of row.forms) claim(formBands, form, owner.headword, bands.get(owner.key));
  }
}

/** One entry per CEFR-J headword: lowest band, ECDICT data of the first variant that has a row. */
export function buildEnglishTable(rows, ecdictRows) {
  const { bands, entries } = mergeHeadwordRows(rows);
  const dictionary = rowsByWord(ecdictRows, entries);
  const formBands = new Map();
  claimHeadwordForms(dictionary, entries, bands, formBands);
  const aliases = new Map();
  const json = entries.map(({ key, headword, variants }) => {
    const band = bands.get(key);
    const row = variants.map(({ text }) => rowFor(text, dictionary)).find(Boolean);
    for (const { key: alias } of variants) if (alias !== headword) claim(aliases, alias, headword, band);
    if (!row) return [headword, band, "", []];
    for (const form of row.forms) claim(formBands, form, headword, band);
    return [headword, band, row.phonetic, row.glosses];
  });
  return { json, aliases, inflections: formBands };
}

/** Build dist/vocab's en-US.json from the pinned CEFR-J workbook and ECDICT CSV. With `stagingDirectory`
 *  the files are written into that folder as-is (the combined build stages both languages there);
 *  otherwise the folder is replaced atomically with only the English files. */
export async function buildEnglishVocab({ cacheDirectory, outputDirectory, stagingDirectory, fetchFile, pins = ENGLISH_PINS, pinnedBytes }) {
  const read = pinnedBytes ?? (await import("./vocab-build.mjs")).pinnedBytes;
  const cefrjBytes = await read(pins.cefrj, cacheDirectory, fetchFile);
  const ecdictBytes = await read(pins.ecdict, cacheDirectory, fetchFile);
  const table = buildEnglishTable(readCefrWorkbook(Buffer.from(cefrjBytes)), parseEcdict(Buffer.from(ecdictBytes).toString("utf8")));
  const stage = directory => stageEnglish(directory, table);
  if (stagingDirectory !== undefined) stage(stagingDirectory);
  else await stageAndSwap(outputDirectory, stage);
}

function stageEnglish(stagingDirectory, table) {
  // Maps serialise as [key, value] pairs; the lookup rebuilds them on load.
  fs.writeFileSync(path.join(stagingDirectory, "en-US.json"), JSON.stringify({
    entries: table.json,
    aliases: [...table.aliases],
    inflections: [...table.inflections],
  }));
}
