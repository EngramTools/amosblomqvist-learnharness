import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "./json-record.ts";
import type { PitchOverlay, StoredPitch } from "./read-aloud-contract.ts";

/**
 * Recordings and pitch curves live here, not in answers or results: the host sends those to the model.
 * Both are named by the SHA-256 of their content, so a reference never carries a path.
 */
const DIRECTORY = "clips";
const CLIP_SUFFIX = ".wav";
const PITCH_SUFFIX = ".pitch.json";
const CLIP_REFERENCE = /^clip:([a-f0-9]{64})$/;
const PITCH_REFERENCE = /^pitch:([a-f0-9]{64})$/;
const CLIP_FILE = /^[a-f0-9]{64}\.wav$/;
const PITCH_FILE = /^[a-f0-9]{64}\.pitch\.json$/;

/**
 * No view plays a graded recording back, so a clip is only needed until its draft is submitted (and
 * resubmitted). A typical clip is about 100 KB, so this holds roughly 2,000 of them.
 */
export const RETAINED_CLIP_BYTES = 200 * 1024 * 1024;
/** Old chats draw pitch curves; one whose file is gone shows the unavailable note. */
export const RETAINED_PITCH_FILES = 2_000;

const UNKNOWN_CLIP = "The recording is no longer stored. Record it again.";

function writePrivate(directory: string, name: string, data: Uint8Array | string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, data, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, path.join(directory, name));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function hashOf(reference: string, pattern: RegExp, invalid: string): string {
  const hash = pattern.exec(reference)?.[1];
  if (hash === undefined) throw new Error(invalid);
  return hash;
}

type Retention = {
  files: RegExp;
  /** The file just written: it counts towards the limit and is never deleted. */
  saved: string;
  limit: number;
  /** What one file of `size` bytes counts towards the limit. */
  weigh(size: number): number;
  /** Stored clip files still needed by an unsent draft or resubmittable chat. */
  keep: ReadonlySet<string>;
};

/** Clip references listed for drafts and open chats; optional and ignored when missing or damaged. */
const REFERENCED_CLIPS = "referenced-clips.json";

function clipNameOf(reference: string): string | undefined {
  const hash = CLIP_REFERENCE.exec(reference)?.[1];
  return hash === undefined ? undefined : `${hash}${CLIP_SUFFIX}`;
}

function keptClipNames(dataDirectory: string, references: Iterable<string>): Set<string> {
  const names = new Set<string>();
  const keep = (reference: string) => {
    const name = clipNameOf(reference);
    if (name !== undefined) names.add(name);
  };
  for (const reference of references) keep(reference);
  try {
    const listed: unknown = JSON.parse(fs.readFileSync(path.join(dataDirectory, REFERENCED_CLIPS), "utf8"));
    if (Array.isArray(listed)) for (const reference of listed) if (typeof reference === "string") keep(reference);
  } catch {
    // No list yet, or not readable: pruning uses only the references passed in.
  }
  return names;
}

/** Delete the oldest matching files until what is left fits the limit. */
function pruneOldest(directory: string, { files, saved, limit, weigh, keep }: Retention): void {
  const found = fs.readdirSync(directory).filter(name => files.test(name)).flatMap(name => {
    const file = path.join(directory, name);
    const stats = fs.statSync(file, { throwIfNoEntry: false });
    return stats ? [{ file, name, weight: weigh(stats.size), modified: stats.mtimeMs }] : [];
  });
  let total = found.reduce((sum, entry) => sum + entry.weight, 0);
  for (const entry of found.sort((left, right) => left.modified - right.modified)) {
    if (total <= limit) return;
    if (entry.name === saved || keep.has(entry.name)) continue;
    fs.rmSync(entry.file, { force: true });
    total -= entry.weight;
  }
}

/** Store one validated WAV clip and return its `clip:<hash>` reference. */
export function saveClip(
  dataDirectory: string,
  clip: Uint8Array,
  maxBytes = RETAINED_CLIP_BYTES,
  references: Iterable<string> = [],
): string {
  const directory = path.join(dataDirectory, DIRECTORY);
  const hash = createHash("sha256").update(clip).digest("hex");
  const name = `${hash}${CLIP_SUFFIX}`;
  writePrivate(directory, name, clip);
  pruneOldest(directory, {
    files: CLIP_FILE,
    saved: name,
    limit: maxBytes,
    weigh: size => size,
    keep: keptClipNames(dataDirectory, references),
  });
  return `clip:${hash}`;
}

export function readClip(dataDirectory: string, reference: string): Uint8Array {
  const hash = hashOf(reference, CLIP_REFERENCE, "The recording reference is not valid.");
  try {
    return new Uint8Array(fs.readFileSync(path.join(dataDirectory, DIRECTORY, `${hash}${CLIP_SUFFIX}`)));
  } catch (error) {
    throw new Error(UNKNOWN_CLIP, { cause: error });
  }
}

/** Swap the curves of a graded drill for a marker; an unavailable overlay is already small. */
export function storePitch(dataDirectory: string, overlay: PitchOverlay, maxFiles = RETAINED_PITCH_FILES): PitchOverlay | StoredPitch {
  if (overlay.mode === "unavailable") return overlay;
  try {
    const data = JSON.stringify(overlay);
    const hash = createHash("sha256").update(data).digest("hex");
    const directory = path.join(dataDirectory, DIRECTORY);
    const name = `${hash}${PITCH_SUFFIX}`;
    writePrivate(directory, name, data);
    pruneOldest(directory, { files: PITCH_FILE, saved: name, limit: maxFiles, weigh: () => 1, keep: new Set() });
    return { mode: "stored", ref: `pitch:${hash}` };
  } catch {
    return { mode: "unavailable", reason: "The pitch overlay could not be saved." };
  }
}

/** A learner curve, and a reference curve when there is one. */
function hasCurves(value: Record<string, unknown>): boolean {
  return Array.isArray(value.learner) && (value.reference === undefined || Array.isArray(value.reference));
}

function isPitchOverlay(value: unknown): value is PitchOverlay {
  if (!isRecord(value)) return false;
  if (value.mode === "phrase") return hasCurves(value);
  if (value.mode === "unavailable") return typeof value.reason === "string";
  return value.mode === "syllables" && Array.isArray(value.syllables)
    && value.syllables.every(row => isRecord(row) && typeof row.pinyin === "string" && hasCurves(row));
}

export function readPitch(dataDirectory: string, reference: string): PitchOverlay {
  const hash = hashOf(reference, PITCH_REFERENCE, "The pitch reference is not valid.");
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(dataDirectory, DIRECTORY, `${hash}${PITCH_SUFFIX}`), "utf8"));
    if (isPitchOverlay(value)) return value;
  } catch {
    // Missing or unreadable: the same note as a damaged file.
  }
  return { mode: "unavailable", reason: "The pitch data is no longer stored." };
}
