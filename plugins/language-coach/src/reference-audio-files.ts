import fs from "node:fs";
import path from "node:path";

export const REFERENCE_AUDIO_FILE_EXTENSION = "wav";

const LEGACY_AUDIO_FILE_EXTENSION = "mp3";
const TIMINGS_FILE_SUFFIX = ".timings.json";

/** Judge-specific syllable-timing sidecar beside a cached reference clip. */
export function referenceTimingsFile(directory: string, key: string, judge: string): string {
  return path.join(directory, `${key}.${judge}${TIMINGS_FILE_SUFFIX}`);
}

/** Removes every judge's timings for one key, so a replaced clip cannot serve stale timings. */
export function removeTimingsSidecars(directory: string, key: string): void {
  for (const name of fs.readdirSync(directory)) {
    if (name.startsWith(`${key}.`) && name.endsWith(TIMINGS_FILE_SUFFIX)) {
      fs.rmSync(path.join(directory, name), { force: true });
    }
  }
}

/** The cache key a `<key>.wav` name carries, or undefined for any other file. */
function audioKeyOf(name: string): string | undefined {
  return name.endsWith(`.${REFERENCE_AUDIO_FILE_EXTENSION}`)
    ? name.slice(0, -REFERENCE_AUDIO_FILE_EXTENSION.length - 1)
    : undefined;
}

/** The cache key a `<key>.<judge>.timings.json` name carries, or undefined for any other file. */
function timingsKeyOf(name: string): string | undefined {
  if (!name.endsWith(TIMINGS_FILE_SUFFIX)) return undefined;
  const separator = name.indexOf(".");
  return separator === -1 ? "" : name.slice(0, separator);
}

function shouldPrune(name: string, retained: ReadonlySet<string>, liveAudioKeys: ReadonlySet<string>): boolean {
  const audioKey = audioKeyOf(name);
  if (audioKey !== undefined) return !retained.has(audioKey);
  const timingsKey = timingsKeyOf(name);
  if (timingsKey !== undefined) return !liveAudioKeys.has(timingsKey);
  return name.endsWith(`.${LEGACY_AUDIO_FILE_EXTENSION}`);
}

/** Keeps only indexed clips and the sidecars beside them; legacy mp3s and orphaned sidecars go. */
export function pruneReferenceAudio(directory: string, retainedKeys: readonly string[]): void {
  const retained = new Set(retainedKeys);
  const names = fs.readdirSync(directory);
  const liveAudioKeys = new Set(
    names.flatMap(name => {
      const key = audioKeyOf(name);
      return key !== undefined && retained.has(key) ? [key] : [];
    }),
  );
  for (const name of names) {
    if (shouldPrune(name, retained, liveAudioKeys)) fs.rmSync(path.join(directory, name), { force: true });
  }
}
