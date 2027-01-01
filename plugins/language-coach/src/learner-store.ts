import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { CoachLocale } from "./judge-types.ts";
import { isRecord } from "./json-record.ts";
import {
  KNOWN_INTERVAL_DAYS,
  rateNewReviewSchedule,
  rateReviewSchedule,
  readReviewSchedule,
  type Grade,
  type ReviewSchedule,
} from "./review-schedule.ts";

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
  words: BankWord[];
  passages: PassageRecord[];
};

type StoredLocales = Partial<Record<CoachLocale, StoredLocaleProfile>>;

export type LearnerProfilePatch = { interests?: unknown; workingLevel?: unknown };

export type WordBankStatus = "learning" | "known";
export type BankWord = { word: string; status: WordBankStatus; schedule?: ReviewSchedule };
/** One graded passage in the learner's history; later question types widen `mode`. */
export type PassageRecord = { mode: string; score: number; at: number };

export type ReaderPreferences = { showPinyin: boolean };
/** The stored shape: `showPinyin` stays absent until the learner first touches the switch. */
type StoredPreferences = { showPinyin?: boolean };
type StoredFile = { locales: StoredLocales; preferences: StoredPreferences };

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

/** One saved interest: trimmed, inner whitespace collapsed; blanks return undefined so the caller drops them. */
function interestText(entry: unknown): string | undefined {
  if (typeof entry !== "string") throw new Error("Expected a list of interests.");
  const text = entry.trim().replace(/\s+/g, " ");
  if (!text) return undefined;
  if (text.length > MAX_INTEREST_LENGTH) throw new Error("An interest must be at most 60 characters.");
  return text;
}

/** Trim, collapse inner whitespace, drop blanks, then deduplicate case-insensitively. */
export function normalizeInterests(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("Expected a list of interests.");
  const seen = new Set<string>();
  const interests: string[] = [];
  for (const entry of value) {
    const text = interestText(entry);
    if (text === undefined) continue;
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
  const validLevel = typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= count;
  if (!validLevel) {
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

const isBankStatus = (value: unknown): value is WordBankStatus => value === "learning" || value === "known";

function storedBankWord(entry: unknown): BankWord {
  if (!isRecord(entry)) unreadable();
  const { word, status } = entry;
  if (typeof word !== "string" || !isBankStatus(status)) unreadable();
  if (entry.schedule === undefined) return { word, status };
  return { word, status, schedule: readReviewSchedule(entry.schedule) ?? unreadable() };
}

function storedBankWords(value: unknown): BankWord[] {
  if (!Array.isArray(value)) unreadable();
  return value.map(storedBankWord);
}

function storedPassages(value: unknown): PassageRecord[] {
  if (!Array.isArray(value)) unreadable();
  const passages: PassageRecord[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.mode !== "string" || typeof entry.score !== "number" || typeof entry.at !== "number") unreadable();
    passages.push({ mode: entry.mode, score: entry.score, at: entry.at });
  }
  return passages;
}

function storedLocale(value: unknown, locale: CoachLocale): StoredLocaleProfile {
  if (!isRecord(value)) unreadable();
  const workingLevel = storedWorkingLevel(value.workingLevel, locale);
  const interests = storedInterests(value.interests);
  return {
    ...(workingLevel === undefined ? {} : { workingLevel }),
    ...(interests === undefined ? {} : { interests }),
    words: storedBankWords(value.words),
    passages: storedPassages(value.passages),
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

function storedPreferences(value: unknown): StoredPreferences {
  if (value === undefined) return {};
  if (!isRecord(value)) unreadable();
  if (value.showPinyin !== undefined && typeof value.showPinyin !== "boolean") unreadable();
  return value.showPinyin === undefined ? {} : { showPinyin: value.showPinyin };
}

function readStoredFile(directory: string): StoredFile {
  const file = path.join(directory, STORE_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { locales: {}, preferences: {} };
    throw new Error(LEARNER_PROFILE_UNREADABLE, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(LEARNER_PROFILE_UNREADABLE, { cause: error });
  }
  if (!isRecord(parsed) || parsed.version !== STORE_VERSION) unreadable();
  return { locales: storedLocales(parsed.locales), preferences: storedPreferences(parsed.preferences) };
}

function writeStoredFile(directory: string, stored: StoredFile): void {
  const file = path.join(directory, STORE_FILE);
  const temporary = path.join(directory, `.${STORE_FILE}-${randomUUID()}.tmp`);
  fs.mkdirSync(directory, { recursive: true });
  const hasPreferences = Object.keys(stored.preferences).length > 0;
  const record = {
    version: STORE_VERSION,
    locales: stored.locales,
    ...(hasPreferences ? { preferences: stored.preferences } : {}),
  };
  try {
    fs.writeFileSync(
      temporary,
      JSON.stringify(record) + "\n",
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
  private constructor(private readonly directory: string, private locales: StoredLocales, private preferences: StoredPreferences) {}

  static load(directory: string): LearnerStore {
    const stored = readStoredFile(directory);
    return new LearnerStore(directory, stored.locales, stored.preferences);
  }

  read(locale: CoachLocale): LearnerProfileView {
    return viewOf(locale, profileOf(locale, this.locales[locale]));
  }

  /** The graded passages, oldest first. */
  passages(locale: CoachLocale): PassageRecord[] {
    return [...(this.locales[locale]?.passages ?? [])];
  }

  /** The banked headwords the learner already knows. */
  knownWords(locale: CoachLocale): Set<string> {
    return new Set(this.locales[locale]?.words.filter(word => word.status === "known").map(word => word.word));
  }

  /** The banked headwords the learner is still learning. */
  learningWords(locale: CoachLocale): Set<string> {
    return new Set(this.locales[locale]?.words.filter(word => word.status === "learning").map(word => word.word));
  }

  /** The bank entry for a headword, or undefined when it is not banked. */
  bankWord(locale: CoachLocale, word: string): BankWord | undefined {
    return this.locales[locale]?.words.find(entry => entry.word === word);
  }

  /** Due `learning` words, most overdue first; a word with no schedule is due now, so it follows every word already overdue. */
  dueLearning(locale: CoachLocale, now: number): BankWord[] {
    const dueAt = (entry: BankWord) => entry.schedule?.due ?? now;
    return (this.locales[locale]?.words ?? [])
      .filter(entry => entry.status === "learning" && dueAt(entry) <= now)
      .sort((left, right) => dueAt(left) - dueAt(right));
  }

  /** Rate a banked word's own schedule. A first rating creates its card; an interval of
   *  `KNOWN_INTERVAL_DAYS` or more marks it `known`, and a `known` word never moves back. */
  rateWord(locale: CoachLocale, word: string, rating: Grade, now: number): BankWord {
    const stored = this.locales[locale] ?? { words: [], passages: [] };
    const index = stored.words.findIndex(entry => entry.word === word);
    if (index < 0) throw new Error("The word is no longer in the bank.");
    const entry = stored.words[index]!;
    const schedule = entry.schedule === undefined ? rateNewReviewSchedule(rating, now) : rateReviewSchedule(entry.schedule, rating, now);
    const status = entry.status === "known" || schedule.scheduled_days >= KNOWN_INTERVAL_DAYS ? "known" : "learning";
    const words = stored.words.slice();
    words[index] = { ...entry, status, schedule };
    this.commit(locale, { ...stored, words });
    return words[index]!;
  }

  /** Bank a headword as `learning`; a word already banked (learning or known) keeps its status. */
  addLearning(locale: CoachLocale, word: string): void {
    const stored = this.locales[locale] ?? { words: [], passages: [] };
    if (stored.words.some(entry => entry.word === word)) return;
    this.commit(locale, { ...stored, words: [...stored.words, { word, status: "learning" }] });
  }

  /** The passage-reader preferences; `showPinyin` is true until the learner turns it off. */
  readerPreferences(): ReaderPreferences {
    return { showPinyin: this.preferences.showPinyin ?? true };
  }

  /** Save the passage-reader preferences in the same write pattern as every other learner.json change. */
  saveReaderPreferences(preferences: ReaderPreferences): ReaderPreferences {
    const next = { ...this.preferences, ...preferences };
    writeStoredFile(this.directory, { locales: this.locales, preferences: next });
    this.preferences = next;
    return { showPinyin: next.showPinyin ?? true };
  }

  /** Append one graded passage to the history and bank its planned headwords as `learning`, in one write. */
  recordPassage(locale: CoachLocale, passage: PassageRecord, learning: string[]): void {
    const stored = this.locales[locale] ?? { words: [], passages: [] };
    const words = [...stored.words];
    for (const word of learning) {
      if (!words.some(entry => entry.word === word)) words.push({ word, status: "learning" });
    }
    this.commit(locale, { ...stored, words, passages: [...stored.passages, passage] });
  }

  /** Set the working level and bank each missing headword as `known`, in one write; a banked word is never changed.
   *  Returns the headwords it added, so the grade can report how many words became known. */
  applyPlacement(locale: CoachLocale, workingLevel: number, headwords: string[]): string[] {
    const stored = this.locales[locale] ?? { words: [], passages: [] };
    const banked = new Set(stored.words.map(entry => entry.word));
    const added = headwords.filter(word => !banked.has(word));
    this.commit(locale, {
      ...stored,
      workingLevel,
      words: [...stored.words, ...added.map(word => ({ word, status: "known" as const }))],
    });
    return added;
  }

  private commit(locale: CoachLocale, next: StoredLocaleProfile): void {
    const locales = { ...this.locales, [locale]: next };
    writeStoredFile(this.directory, { locales, preferences: this.preferences });
    this.locales = locales;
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
    if (changed) this.commit(locale, next);
    return viewOf(locale, profileOf(locale, next));
  }
}
