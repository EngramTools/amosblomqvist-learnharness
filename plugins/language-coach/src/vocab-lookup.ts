import fs from "node:fs";
import path from "node:path";
import type { CoachLocale } from "./judge-types.ts";

/** Dictionary data for a word card; built into dist/vocab by scripts/vocab-build.mjs. */
export type Vocabulary =
  | { status: "ready"; words: Map<string, { pinyin: string; band: number }>; glosses: Record<string, string[]> }
  | { status: "empty" }
  | { status: "unreadable" };

export type WordLookup =
  | { status: "found"; headword: string; band: number; level: string; pronunciation: string; glosses: string[] }
  | { status: "no-entry" }
  | { status: "unavailable"; reason: string };

export const VOCABULARY_UNREADABLE = "vocabulary data is unreadable";

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const isRow = (row: unknown): row is [string, string, number] =>
  Array.isArray(row) && row.length === 3 && typeof row[0] === "string" && typeof row[1] === "string"
  && Number.isInteger(row[2]) && row[2] >= 1 && row[2] <= 7;

const isGlossTable = (value: unknown): value is Record<string, string[]> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.values(value).every(senses => Array.isArray(senses) && senses.every(sense => typeof sense === "string"));

/** A missing folder or file is empty data; a file that exists but is malformed is unreadable. */
export function loadVocabulary(directory: string | undefined): Vocabulary {
  if (!directory) return { status: "empty" };
  const folder = path.join(directory, "vocab");
  try {
    const rows = readJson(path.join(folder, "zh-CN.json"));
    const glosses = readJson(path.join(folder, "zh-CN-glosses.json"));
    if (!Array.isArray(rows) || !rows.every(isRow) || !isGlossTable(glosses)) return { status: "unreadable" };
    const words = new Map(rows.map(([word, pinyin, band]) => [word, { pinyin, band }] as const));
    return { status: "ready", words, glosses: Object.assign(Object.create(null), glosses) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { status: "empty" } : { status: "unreadable" };
  }
}

export function lookupWord(vocabulary: Vocabulary, locale: CoachLocale, surface: string): WordLookup {
  if (vocabulary.status === "unreadable") return { status: "unavailable", reason: VOCABULARY_UNREADABLE };
  if (vocabulary.status === "empty" || locale !== "zh-CN") return { status: "no-entry" };
  const headword = surface.normalize("NFC").trim();
  const entry = vocabulary.words.get(headword);
  if (!entry) return { status: "no-entry" };
  const level = entry.band === 7 ? "HSK 7-9" : `HSK ${entry.band}`;
  return { status: "found", headword, band: entry.band, level, pronunciation: entry.pinyin, glosses: vocabulary.glosses[headword] ?? [] };
}
