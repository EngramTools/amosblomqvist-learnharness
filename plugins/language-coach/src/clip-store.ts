import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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

/**
 * No view plays a graded recording back, so a clip is only needed until its draft is submitted (and
 * resubmitted). The newest ones are kept; 64 clips of 30 s are about 62 MB. Pitch curves are drawn
 * by old chats and are small, so they are never pruned.
 */
export const RETAINED_CLIPS = 64;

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

function pruneClips(directory: string, saved: string): void {
  const others = fs.readdirSync(directory).filter(name => CLIP_FILE.test(name) && name !== saved);
  if (others.length < RETAINED_CLIPS) return;
  const oldestFirst = others
    .map(name => ({ file: path.join(directory, name), modified: fs.statSync(path.join(directory, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((left, right) => left.modified - right.modified);
  for (const { file } of oldestFirst.slice(0, others.length - RETAINED_CLIPS + 1)) fs.rmSync(file, { force: true });
}

/** Store one validated WAV clip and return its `clip:<hash>` reference. */
export function saveClip(dataDirectory: string, clip: Uint8Array): string {
  const directory = path.join(dataDirectory, DIRECTORY);
  const hash = createHash("sha256").update(clip).digest("hex");
  const name = `${hash}${CLIP_SUFFIX}`;
  writePrivate(directory, name, clip);
  pruneClips(directory, name);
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
export function storePitch(dataDirectory: string, overlay: PitchOverlay): PitchOverlay | StoredPitch {
  if (overlay.mode === "unavailable") return overlay;
  try {
    const data = JSON.stringify(overlay);
    const hash = createHash("sha256").update(data).digest("hex");
    writePrivate(path.join(dataDirectory, DIRECTORY), `${hash}${PITCH_SUFFIX}`, data);
    return { mode: "stored", ref: `pitch:${hash}` };
  } catch {
    return { mode: "unavailable", reason: "The pitch overlay could not be saved." };
  }
}

export function readPitch(dataDirectory: string, reference: string): PitchOverlay {
  const hash = hashOf(reference, PITCH_REFERENCE, "The pitch reference is not valid.");
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDirectory, DIRECTORY, `${hash}${PITCH_SUFFIX}`), "utf8")) as PitchOverlay;
  } catch {
    return { mode: "unavailable", reason: "The pitch data is no longer stored." };
  }
}
