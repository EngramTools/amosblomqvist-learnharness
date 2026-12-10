import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { CoachLocale } from "./judge-types.ts";
import { isRecord } from "./json-record.ts";

/** HSK bands for Mandarin and CEFR-J bands for English. */
export const BAND_COUNT = { "en-US": 4, "zh-CN": 6 } as const satisfies Record<CoachLocale, number>;
export const MAX_INTERESTS = 10;
export const MAX_INTEREST_LENGTH = 60;
export const LEARNER_PROFILE_UNREADABLE = "The learner profile could not be read.";

const STORE_FILE = "learner.json";
const STORE_VERSION = 1;
const ENGLISH_LEVEL_LABELS = ["A1", "A2", "B1", "B2"] as const;

export type LevelOption = { level: number; label: string };

export type LearnerProfile = {
  workingLevel: number | null;
  levelLabel: string | null;
  interests: string[];
  needsInterests: boolean;
};

export type LearnerProfileView = LearnerProfile & {
  locale: CoachLocale;
  levelOptions: LevelOption[];
};

/**
 * The stored locale entry. `interests` stays absent until the learner first saves a list;
 * an empty array is a deliberate empty save, which is how the agent knows not to ask again.
 */
type StoredLocaleProfile = {
  workingLevel?: number;
  interests?: string[];
  words: Record<string, unknown>[];
  passages: Record<string, unknown>[];
};

type StoredLocales = Partial<Record<CoachLocale, StoredLocaleProfile>>;

export type LearnerProfilePatch = { interests?: unknown; workingLevel?: unknown };

function unreadable(): never {
  throw new Error(LEARNER_PROFILE_UNREADABLE);
}

export function levelLabel(locale: CoachLocale, level: number): string {
  return locale === "zh-CN" ? `HSK ${level}` : ENGLISH_LEVEL_LABELS[level - 1] ?? "";
}

export function levelOptions(locale: CoachLocale): LevelOption[] {
  return Array.from({ length: BAND_COUNT[locale] }, (_, index) => {
    const level = index + 1;
    return { level, label: levelLabel(locale, level) };
  });
}

/** Trim, collapse inner whitespace, drop blanks, then deduplicate case-insensitively. */
export function normalizeInterests(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("Expected a list of interests.");
  const seen = new Set<string>();
  const interests: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new Error("Expected a list of interests.");
    const text = entry.trim().replace(/\s+/g, " ");
    if (!text) continue;
    if (text.length > MAX_INTEREST_LENGTH) throw new Error("An interest must be at most 60 characters.");
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    interests.push(text);
  }
  if (interests.length > MAX_INTERESTS) throw new Error("At most 10 interests.");
  return interests;
}

/** A save value: null clears the level; anything outside the locale's bands is rejected. */
function readWorkingLevel(value: unknown, locale: CoachLocale): number | undefined {
  if (value === null) return undefined;
  const count = BAND_COUNT[locale];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > count) {
    throw new Error(`Working level must be a whole number from 1 to ${count}.`);
  }
  return value;
}

function storedInterests(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  try {
    return normalizeInterests(value);
  } catch {
    return unreadable();
  }
}

function storedWorkingLevel(value: unknown, locale: CoachLocale): number | undefined {
  if (value === undefined) return undefined;
  try {
    return readWorkingLevel(value, locale);
  } catch {
    return unreadable();
  }
}

function storedRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) unreadable();
  const records: Record<string, unknown>[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) unreadable();
    records.push({ ...entry });
  }
  return records;
}

function storedLocale(value: unknown, locale: CoachLocale): StoredLocaleProfile {
  if (!isRecord(value)) unreadable();
  const workingLevel = storedWorkingLevel(value.workingLevel, locale);
  const interests = storedInterests(value.interests);
  return {
    ...(workingLevel === undefined ? {} : { workingLevel }),
    ...(interests === undefined ? {} : { interests }),
    words: storedRecords(value.words),
    passages: storedRecords(value.passages),
  };
}

function storedLocales(value: unknown): StoredLocales {
  if (value === undefined) return {};
  if (!isRecord(value)) unreadable();
  const locales: StoredLocales = {};
  for (const locale of ["en-US", "zh-CN"] as const) {
    const entry = value[locale];
    if (entry !== undefined) locales[locale] = storedLocale(entry, locale);
  }
  return locales;
}

function readStoredFile(directory: string): StoredLocales {
  const file = path.join(directory, STORE_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(LEARNER_PROFILE_UNREADABLE, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(LEARNER_PROFILE_UNREADABLE, { cause: error });
  }
  if (!isRecord(parsed) || parsed.version !== STORE_VERSION) unreadable();
  return storedLocales(parsed.locales);
}

function writeStoredFile(directory: string, locales: StoredLocales): void {
  const file = path.join(directory, STORE_FILE);
  const temporary = path.join(directory, `.${STORE_FILE}-${randomUUID()}.tmp`);
  fs.mkdirSync(directory, { recursive: true });
  try {
    fs.writeFileSync(
      temporary,
      JSON.stringify({ version: STORE_VERSION, locales }) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function profileOf(locale: CoachLocale, stored: StoredLocaleProfile | undefined): LearnerProfile {
  const workingLevel = stored?.workingLevel ?? null;
  return {
    workingLevel,
    levelLabel: workingLevel === null ? null : levelLabel(locale, workingLevel),
    interests: stored?.interests ? [...stored.interests] : [],
    needsInterests: stored?.interests === undefined,
  };
}

function viewOf(locale: CoachLocale, profile: LearnerProfile): LearnerProfileView {
  return { locale, ...profile, levelOptions: levelOptions(locale) };
}

/** The learner profile file, read on every operation so a damaged file always rejects instead of being overwritten. */
export class LearnerStore {
  private constructor(private readonly directory: string, private locales: StoredLocales) {}

  static load(directory: string): LearnerStore {
    return new LearnerStore(directory, readStoredFile(directory));
  }

  read(locale: CoachLocale): LearnerProfileView {
    return viewOf(locale, profileOf(locale, this.locales[locale]));
  }

  /** Apply only the fields the caller sent; an untouched profile is not rewritten. */
  save(locale: CoachLocale, patch: LearnerProfilePatch): LearnerProfileView {
    const stored = this.locales[locale] ?? { words: [], passages: [] };
    const next: StoredLocaleProfile = { ...stored };
    let changed = false;
    if (Object.hasOwn(patch, "interests")) {
      next.interests = normalizeInterests(patch.interests);
      changed = true;
    }
    if (Object.hasOwn(patch, "workingLevel")) {
      const workingLevel = readWorkingLevel(patch.workingLevel, locale);
      if (workingLevel === undefined) delete next.workingLevel;
      else next.workingLevel = workingLevel;
      changed = true;
    }
    if (changed) {
      const locales = { ...this.locales, [locale]: next };
      writeStoredFile(this.directory, locales);
      this.locales = locales;
    }
    return viewOf(locale, profileOf(locale, next));
  }
}
