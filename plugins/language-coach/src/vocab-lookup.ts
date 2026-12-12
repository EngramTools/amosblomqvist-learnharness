import fs from "node:fs";
import path from "node:path";
import type { CoachLocale } from "./judge-types.ts";

/** Dictionary data for a word card; built into dist/vocab by scripts/vocab-build.mjs. */
export type LanguageVocabulary =
  | {
    status: "ready";
    words: Map<string, { pronunciation: string; band: number }>;
    aliases: Map<string, { headword: string; band: number }>;
    inflections: Map<string, { headword: string; band: number }>;
    glosses: Record<string, string[]>;
  }
  | { status: "empty" }
  | { status: "unreadable" };

export type Vocabulary = { "en-US": LanguageVocabulary; "zh-CN": LanguageVocabulary };

export type WordLookup =
  | { status: "found"; headword: string; band: number; level: string; pronunciation: string; glosses: string[]; form?: string }
  | { status: "no-entry" }
  | { status: "unavailable"; reason: string };

export const VOCABULARY_UNREADABLE = "vocabulary data is unreadable";

const ZH_LEVELS = new Map([[1, "HSK 1"], [2, "HSK 2"], [3, "HSK 3"], [4, "HSK 4"], [5, "HSK 5"], [6, "HSK 6"], [7, "HSK 7-9"]]);
const EN_LEVELS = ["", "A1", "A2", "B1", "B2"];

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const isRow = (row: unknown): row is [string, string, number] =>
  Array.isArray(row) && row.length === 3 && typeof row[0] === "string" && typeof row[1] === "string"
  && Number.isInteger(row[2]) && row[2] >= 1 && row[2] <= 7;

const isGlossTable = (value: unknown): value is Record<string, string[]> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.values(value).every(senses => Array.isArray(senses) && senses.every(sense => typeof sense === "string"));

/** A surface resolves as a headword, then an alias, then an inflected form; the first match wins. */
function resolveEntry(vocabulary: LanguageVocabulary, surface: string): { headword: string; band: number; form?: string } | undefined {
  if (vocabulary.status !== "ready") return undefined;
  const direct = vocabulary.words.get(surface);
  if (direct) return { headword: surface, band: direct.band };
  const alias = vocabulary.aliases.get(surface);
  if (alias) return { headword: alias.headword, band: alias.band };
  const inflected = vocabulary.inflections.get(surface);
  if (inflected) return { headword: inflected.headword, band: inflected.band, form: surface };
  return undefined;
}

function lookupLanguage(vocabulary: LanguageVocabulary, surface: string, levels: Map<number, string> | string[]): WordLookup {
  if (vocabulary.status === "unreadable") return { status: "unavailable", reason: VOCABULARY_UNREADABLE };
  if (vocabulary.status !== "ready") return { status: "no-entry" };
  const entry = resolveEntry(vocabulary, surface);
  if (!entry) return { status: "no-entry" };
  const level = Array.isArray(levels) ? levels[entry.band] : levels.get(entry.band);
  const data = vocabulary.words.get(entry.headword)!;
  const found: WordLookup = {
    status: "found",
    headword: entry.headword,
    band: entry.band,
    level: level ?? "",
    pronunciation: data.pronunciation,
    glosses: vocabulary.glosses[entry.headword] ?? [],
  };
  if (entry.form !== undefined) return { ...found, form: entry.form };
  return found;
}

/** NFC, lower case, curly apostrophes to ASCII, and no leading/trailing non-letter or non-digit. */
function normalizeSurface(surface: string): string {
  return surface.normalize("NFC").toLowerCase().replaceAll("’", "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/** One language's data: a missing folder or file is empty; a malformed file is unreadable. */
function loadLanguage(folder: string, files: string[], validate: (values: unknown[]) => LanguageVocabulary): LanguageVocabulary {
  const values: unknown[] = [];
  try {
    for (const name of files) values.push(readJson(path.join(folder, name)));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { status: "empty" } : { status: "unreadable" };
  }
  return validate(values);
}

const isEntryTable = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isKeyList = (value: unknown): value is [string, { headword: string; band: number }][] =>
  Array.isArray(value) && value.every(pair => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string"
    && isEntryTable(pair[1]) && typeof pair[1].headword === "string" && Number.isInteger(pair[1].band));

const isEnRow = (row: unknown): row is [string, number, string, string[]] =>
  Array.isArray(row) && row.length === 4 && typeof row[0] === "string" && Number.isInteger(row[1])
  && row[1] >= 1 && row[1] <= 4 && typeof row[2] === "string" && isGlossTable({ senses: row[3] });

function loadEn([value]: unknown[]): LanguageVocabulary {
  if (!isEntryTable(value) || !Array.isArray(value.entries) || !value.entries.every(isEnRow)
    || !isKeyList(value.aliases) || !isKeyList(value.inflections)) return { status: "unreadable" };
  const words = new Map<string, { pronunciation: string; band: number }>();
  const glosses: Record<string, string[]> = {};
  for (const [headword, band, pronunciation, senses] of value.entries as [string, number, string, string[]][]) {
    words.set(headword, { pronunciation, band });
    glosses[headword] = senses;
  }
  if (![...value.aliases, ...value.inflections].every(([, target]) =>
    target.band >= 1 && target.band <= 4 && words.get(target.headword)?.band === target.band)) return { status: "unreadable" };
  // Preserve display headwords while routing normalised direct surfaces before aliases.
  const aliases = new Map(value.aliases);
  for (const [headword, data] of words) {
    aliases.set(normalizeSurface(headword), { headword, band: data.band });
  }
  return {
    status: "ready",
    words,
    aliases,
    inflections: new Map(value.inflections as [string, { headword: string; band: number }][]),
    glosses: Object.assign(Object.create(null), glosses),
  };
}


function loadZh([rows, glosses]: unknown[]): LanguageVocabulary {
  if (!Array.isArray(rows) || !rows.every(isRow) || !isGlossTable(glosses)) return { status: "unreadable" };
  const words = new Map((rows as [string, string, number][]).map(([word, pinyin, band]) => [word, { pronunciation: pinyin, band }] as const));
  return { status: "ready", words, aliases: new Map(), inflections: new Map(), glosses: Object.assign(Object.create(null), glosses) };
}

function emptyVocabulary(): Vocabulary {
  const empty: LanguageVocabulary = { status: "empty" };
  return { "en-US": empty, "zh-CN": empty };
}

/** A missing folder or file is empty data for that language only; a malformed file is unreadable, again for that language only. */
export function loadVocabulary(directory: string | undefined): Vocabulary {
  if (!directory) return emptyVocabulary();
  const folder = path.join(directory, "vocab");
  return {
    "en-US": loadLanguage(folder, ["en-US.json"], loadEn),
    "zh-CN": loadLanguage(folder, ["zh-CN.json", "zh-CN-glosses.json"], loadZh),
  };
}

export function lookupWord(vocabulary: Vocabulary, locale: CoachLocale, surface: string): WordLookup {
  if (locale === "en-US") return lookupLanguage(vocabulary["en-US"], normalizeSurface(surface), EN_LEVELS);
  const headword = surface.normalize("NFC").trim();
  return lookupLanguage(vocabulary["zh-CN"], headword, ZH_LEVELS);
}
