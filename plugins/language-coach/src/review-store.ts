import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isRecord } from "./json-record.ts";
import type { CoachLocale } from "./judge-types.ts";
import {
  initialWeakSchedule,
  isReviewDue,
  rateReviewSchedule,
  type ReviewSchedule,
  type Grade,
} from "./review-schedule.ts";
import { reviewKey, type ReviewKind, type WeakObservation } from "./weak-sounds.ts";

const STORE_FILE = "review-items.json";
const STORE_VERSION = 1;
const STORE_UNREADABLE = "The weak-sound review store could not be read.";
/** Long enough for any dictionary word, short enough that one word cannot become a paragraph. */
const REVIEW_TEXT_MAX_LENGTH = 80;

/** Bound externally sourced drill text to one short line before it is stored or shown to a model. */
function safeReviewText(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, REVIEW_TEXT_MAX_LENGTH);
}

/** One stored weak sound: a candidate before its second weak drill, a review item after it. */
export type StoredReview = {
  id: string;
  language: CoachLocale;
  kind: ReviewKind;
  sound: string;
  example: string;
  weakDrills: number;
  createdAt: number;
  updatedAt: number;
  schedule?: ReviewSchedule;
};

export type ReviewItem = StoredReview & { schedule: ReviewSchedule };

/** The small model-facing projection of a due review. */
export type DueReview = {
  id: string;
  language: CoachLocale;
  kind: ReviewKind;
  sound: string;
  text: string;
  due: number;
};

type StoredFile = { version: number; entries: StoredReview[] };

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function hasSchedule(entry: StoredReview): entry is ReviewItem {
  return entry.schedule !== undefined;
}

function readSchedule(value: unknown): ReviewSchedule | undefined {
  if (!isRecord(value)) return undefined;
  const { due, stability, difficulty, elapsed_days, scheduled_days, learning_steps, reps, lapses, state, last_review } = value;
  if (!isFiniteNumber(due) || !isFiniteNumber(stability) || !isFiniteNumber(difficulty)) return undefined;
  if (!isFiniteNumber(elapsed_days) || !isFiniteNumber(scheduled_days) || !isFiniteNumber(learning_steps)) return undefined;
  if (!isFiniteNumber(reps) || !isFiniteNumber(lapses)) return undefined;
  if (!isFiniteNumber(state) || state < 0 || state > 3) return undefined;
  if (last_review !== null && !isFiniteNumber(last_review)) return undefined;
  return { due, stability, difficulty, elapsed_days, scheduled_days, learning_steps, reps, lapses, state, last_review };
}

function readEntry(value: unknown): StoredReview | undefined {
  if (!isRecord(value)) return undefined;
  const { id, language, kind, sound, example, weakDrills, createdAt, updatedAt, schedule: rawSchedule } = value;
  if (typeof id !== "string" || !id) return undefined;
  if (typeof sound !== "string" || !sound) return undefined;
  if (typeof example !== "string") return undefined;
  const safeExample = safeReviewText(example);
  if (!safeExample) return undefined;
  if (language !== "en-US" && language !== "zh-CN") return undefined;
  if (kind !== "phoneme" && kind !== "syllable") return undefined;
  if (!isFiniteNumber(weakDrills) || !isFiniteNumber(createdAt) || !isFiniteNumber(updatedAt)) return undefined;
  const schedule = rawSchedule === undefined ? undefined : readSchedule(rawSchedule);
  if (rawSchedule !== undefined && schedule === undefined) return undefined;
  return {
    id,
    language,
    kind,
    sound,
    example: safeExample,
    weakDrills,
    createdAt,
    updatedAt,
    ...(schedule ? { schedule } : {}),
  };
}

function readStoredFile(directory: string): StoredReview[] {
  const file = path.join(directory, STORE_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(STORE_UNREADABLE, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(STORE_UNREADABLE, { cause: error });
  }
  if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !Array.isArray(parsed.entries)) {
    throw new Error(STORE_UNREADABLE);
  }
  return parsed.entries.flatMap(entry => {
    const stored = readEntry(entry);
    return stored ? [stored] : [];
  });
}

function writeStoredFile(directory: string, entries: StoredReview[]): void {
  const file = path.join(directory, STORE_FILE);
  const temporary = path.join(directory, `.${STORE_FILE}-${randomUUID()}.tmp`);
  fs.mkdirSync(directory, { recursive: true });
  const stored: StoredFile = { version: STORE_VERSION, entries };
  try {
    fs.writeFileSync(temporary, JSON.stringify(stored) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * The plugin's own weak-sound ledger. A sound enters as a candidate after one weak drill and
 * becomes a due review item after the second; later weak drills leave the item alone.
 */
export class ReviewStore {
  private entries: StoredReview[];

  private constructor(private readonly directory: string, entries: StoredReview[]) {
    this.entries = entries;
  }

  static load(directory: string): ReviewStore {
    return new ReviewStore(directory, readStoredFile(directory));
  }

  /** Record one drill's weak sounds, creating review items whose second weak drill has arrived. */
  observe(observations: WeakObservation[], now: number): ReviewItem[] {
    const next = this.entries.map(entry => ({ ...entry }));
    const created: ReviewItem[] = [];
    let changed = false;
    for (const observation of observations) {
      const example = safeReviewText(observation.example);
      if (!example) continue;
      const id = reviewKey(observation.language, observation.kind, observation.sound);
      const existing = next.find(entry => entry.id === id);
      if (existing) {
        if (hasSchedule(existing)) continue;
        existing.schedule = initialWeakSchedule(now);
        existing.weakDrills = 2;
        existing.updatedAt = now;
        if (hasSchedule(existing)) created.push(existing);
        changed = true;
        continue;
      }
      next.push({
        id,
        language: observation.language,
        kind: observation.kind,
        sound: observation.sound,
        example,
        weakDrills: 1,
        createdAt: now,
        updatedAt: now,
      });
      changed = true;
    }
    if (changed) {
      writeStoredFile(this.directory, next);
      this.entries = next;
    }
    return created;
  }

  find(language: CoachLocale, kind: ReviewKind, sound: string): ReviewItem | undefined {
    const id = reviewKey(language, kind, sound);
    return this.entries.find((entry): entry is ReviewItem => entry.id === id && hasSchedule(entry));
  }

  due(language: CoachLocale, now: number): DueReview[] {
    return this.entries
      .filter((entry): entry is ReviewItem => hasSchedule(entry) && entry.language === language && isReviewDue(entry.schedule, now))
      .sort((left, right) => left.schedule.due - right.schedule.due)
      .map(entry => ({
        id: entry.id,
        language: entry.language,
        kind: entry.kind,
        sound: entry.sound,
        text: entry.example,
        due: entry.schedule.due,
      }));
  }

  rate(item: ReviewItem, rating: Grade, now: number): ReviewItem {
    const index = this.entries.findIndex(entry => entry.id === item.id);
    const stored = index < 0 ? undefined : this.entries[index];
    if (!stored?.schedule) throw new Error("The spoken review is no longer stored.");
    const updated: ReviewItem = {
      ...stored,
      schedule: rateReviewSchedule(stored.schedule, rating, now),
      updatedAt: now,
    };
    const next = this.entries.slice();
    next[index] = updated;
    writeStoredFile(this.directory, next);
    this.entries = next;
    return updated;
  }
}
