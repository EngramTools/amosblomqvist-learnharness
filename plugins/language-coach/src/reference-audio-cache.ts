import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_REFERENCE_CACHE_ENTRIES = 64;

const INDEX_FILE = "index.json";
const LOCK_FILE = ".index.lock";
const KEY_PATTERN = /^[a-f0-9]{64}$/;
const LOCK_WAIT_MS = 20;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

/** The folder that holds the cached audio files and their index. */
type CacheDirectory = string;
/** The SHA-256 hex key of one cached reference audio. */
type CacheKey = string;

export type ReferenceAudioIdentity = { voice: string; text: string; pronunciation: string; outputFormat: string };
export const REFERENCE_AUDIO_FILE_EXTENSION = "wav";
export type CachedReferenceAudio = { audio: Uint8Array; contentType: string };

type CacheEntry = { key: CacheKey; contentType: string };
type StoreReferenceAudio = {
  directory: CacheDirectory;
  key: CacheKey;
  audio: Uint8Array;
  contentType: string;
  maxEntries?: number;
};

export function referenceAudioKey(identity: ReferenceAudioIdentity): string {
  return createHash("sha256")
    .update(JSON.stringify([identity.voice, identity.text, identity.pronunciation, identity.outputFormat]))
    .digest("hex");
}

function audioFile(directory: CacheDirectory, key: CacheKey): string {
  return path.join(directory, `${key}.${REFERENCE_AUDIO_FILE_EXTENSION}`);
}

/** Judge-specific syllable-timing sidecar beside a cached reference clip. */
export function referenceTimingsFile(directory: CacheDirectory, key: CacheKey, judge: string): string {
  return path.join(directory, `${key}.${judge}.timings.json`);
}

function removeTimingsSidecars(directory: CacheDirectory, key: CacheKey): void {
  for (const name of fs.readdirSync(directory)) {
    if (name.startsWith(`${key}.`) && name.endsWith(".timings.json")) fs.rmSync(path.join(directory, name), { force: true });
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEntry(value: unknown): value is CacheEntry {
  return record(value)
    && typeof value.key === "string" && KEY_PATTERN.test(value.key)
    && typeof value.contentType === "string";
}

/** A damaged index is treated as an empty cache; cached audio is always regenerable. */
function readIndex(directory: CacheDirectory): CacheEntry[] {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(directory, INDEX_FILE), "utf8"));
    return Array.isArray(value) ? value.filter(isEntry) : [];
  } catch {
    return [];
  }
}

function writeTemporary(directory: CacheDirectory, prefix: string, data: string | Uint8Array): string {
  const temporary = path.join(directory, `.${prefix}-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, data, { flag: "wx", mode: 0o600 });
    return temporary;
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function writeIndex(directory: CacheDirectory, entries: CacheEntry[]): void {
  const temporary = writeTemporary(directory, "index", JSON.stringify(entries) + "\n");
  try {
    fs.renameSync(temporary, path.join(directory, INDEX_FILE));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function writeAudio(directory: CacheDirectory, key: CacheKey, audio: Uint8Array): void {
  const temporary = writeTemporary(directory, key, audio);
  try {
    fs.renameSync(temporary, audioFile(directory, key));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function cacheLimit(maxEntries: number | undefined): number {
  return maxEntries !== undefined && Number.isSafeInteger(maxEntries) && maxEntries > 0
    ? maxEntries
    : DEFAULT_REFERENCE_CACHE_ENTRIES;
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** The owner token tells a later waiter whether the lock file is still the one it took. */
function readLockToken(filename: string): string {
  try {
    return fs.readFileSync(filename, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Removes only the owner's own lock, so a takeover cannot delete a fresh lock. A lock that has
 * gone stale is left in place: a waiter may be taking it over, and a holder that unlinks it
 * between the takeover's witness check and its rename would let a new writer's lock be clobbered.
 *
 * Remaining limit: the lock is an mtime lease, so it cannot fence a holder (or a breaker) that is
 * paused past LOCK_STALE_MS, and releaseLock leaves a lock that has gone stale for the next
 * waiter to break. Mutual exclusion holds for holders that finish within the lease.
 */
function releaseLock(file: string, token: string): void {
  const lock = fs.statSync(file, { throwIfNoEntry: false });
  if (!lock || Date.now() - lock.mtimeMs > LOCK_STALE_MS) return;
  if (readLockToken(file) === token) fs.rmSync(file, { force: true });
}

/** One claim name per observed lock, so exactly one breaker can link a fresh claim. */
function claimFile(file: string, observed: fs.Stats): string {
  return `${file}.${observed.ino}.takeover`;
}

/** Links a fresh candidate under the claim name; false means somebody else claimed it. */
function createClaim(file: string, observed: fs.Stats, token: string): boolean {
  const candidate = writeTemporary(path.dirname(file), "lock", token);
  try {
    fs.linkSync(candidate, claimFile(file, observed));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  } finally {
    fs.rmSync(candidate, { force: true });
  }
}

/** Hard-links the lock under a witness name so the path can be rechecked without going missing. */
function witnessPath(file: string, observed: fs.Stats): string {
  return `${file}.${observed.ino}.witness`;
}

/**
 * Replaces the observed lock with the claim in one atomic rename, so the lock is never
 * missing and a third waiter cannot take it. The witness link catches a lock that was
 * released and re-created after it was observed.
 */
function installClaim(file: string, observed: fs.Stats, token: string): (() => void) | undefined {
  const claim = claimFile(file, observed);
  const witness = witnessPath(file, observed);
  fs.rmSync(witness, { force: true });
  try {
    fs.linkSync(file, witness);
  } catch {
    fs.rmSync(claim, { force: true });
    return undefined;
  }
  try {
    const linked = fs.statSync(witness, { throwIfNoEntry: false });
    const current = fs.statSync(file, { throwIfNoEntry: false });
    if (!linked || !current || linked.ino !== observed.ino || linked.mtimeMs !== observed.mtimeMs || current.ino !== observed.ino) {
      fs.rmSync(claim, { force: true });
      return undefined;
    }
    fs.renameSync(claim, file);
    // A breaker paused past LOCK_STALE_MS can resume and rename another waiter's claim over the
    // live lock; it gives up unless the lock it installed carries its own token.
    if (readLockToken(file) !== token) return undefined;
  } catch (error) {
    fs.rmSync(claim, { force: true });
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined; // Another waiter adopted the claim first.
  } finally {
    fs.rmSync(witness, { force: true });
  }
  return () => releaseLock(file, token);
}

/** Creates the lock file exclusively; undefined means another writer holds it. */
function takeLock(file: string, token: string): (() => void) | undefined {
  try {
    const handle = fs.openSync(file, "wx");
    fs.writeSync(handle, token);
    fs.closeSync(handle);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return undefined;
  }
  return () => releaseLock(file, token);
}

function breakLockIfStale(file: string, token: string): (() => void) | undefined {
  const observed = fs.statSync(file, { throwIfNoEntry: false });
  if (!observed || Date.now() - observed.mtimeMs <= LOCK_STALE_MS) return undefined;
  if (createClaim(file, observed, token)) return installClaim(file, observed, token);
  // A claim left by a crashed breaker is itself a stale lock: break it like one, which replaces
  // it atomically with this waiter's own fresh claim, then install that over the observed lock
  // with the same witness checks. Nothing is renamed over the lock unchecked.
  return breakLockIfStale(claimFile(file, observed), token) ? installClaim(file, observed, token) : undefined;
}

/** Serialises index updates so two writers cannot lose each other's entries. */
export async function acquireIndexLock(directory: CacheDirectory): Promise<() => void> {
  const file = path.join(directory, LOCK_FILE);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    const token = randomUUID();
    const release = takeLock(file, token) ?? breakLockIfStale(file, token);
    if (release) return release;
    if (Date.now() > deadline) throw new Error("The reference audio cache is locked by another writer.");
    await sleep(LOCK_WAIT_MS);
  }
}

/** Audio without an index entry is unreachable, so it is removed instead of lingering. */
function pruneOrphanAudio(directory: CacheDirectory, entries: CacheEntry[]): void {
  const extension = REFERENCE_AUDIO_FILE_EXTENSION;
  const known = new Set(entries.map(entry => `${entry.key}.${extension}`));
  for (const name of fs.readdirSync(directory)) {
    if (name.endsWith(`.${extension}`) && !known.has(name)) {
      const key = name.slice(0, -extension.length - 1);
      fs.rmSync(path.join(directory, name), { force: true });
      removeTimingsSidecars(directory, key);
    }
  }
}

export function readCachedReferenceAudio(directory: CacheDirectory, key: CacheKey): CachedReferenceAudio | undefined {
  const entry = readIndex(directory).find(item => item.key === key);
  if (!entry) return undefined;
  try {
    const audio = new Uint8Array(fs.readFileSync(audioFile(directory, key)));
    return audio.length ? { audio, contentType: entry.contentType } : undefined;
  } catch {
    return undefined;
  }
}

/** Insertion order is age order, so the first entries are the oldest. */
export async function writeCachedReferenceAudio(store: StoreReferenceAudio): Promise<void> {
  fs.mkdirSync(store.directory, { recursive: true });
  const release = await acquireIndexLock(store.directory);
  try {
    const entries = readIndex(store.directory).filter(entry => entry.key !== store.key
      && fs.existsSync(audioFile(store.directory, entry.key)));
    writeAudio(store.directory, store.key, store.audio);
    entries.push({ key: store.key, contentType: store.contentType });
    const evicted = entries.splice(0, Math.max(0, entries.length - cacheLimit(store.maxEntries)));
    for (const entry of evicted) {
      fs.rmSync(audioFile(store.directory, entry.key), { force: true });
      removeTimingsSidecars(store.directory, entry.key);
    }
    writeIndex(store.directory, entries);
    pruneOrphanAudio(store.directory, entries);
  } finally {
    release();
  }
}
