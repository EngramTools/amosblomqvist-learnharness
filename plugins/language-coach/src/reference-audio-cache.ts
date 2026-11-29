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

export type ReferenceAudioIdentity = { voice: string; text: string; pronunciation: string };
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
    .update(JSON.stringify([identity.voice, identity.text, identity.pronunciation]))
    .digest("hex");
}

function audioFile(directory: CacheDirectory, key: CacheKey): string {
  return path.join(directory, `${key}.mp3`);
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

/** Removes only the owner's own lock, so a takeover cannot delete a fresh lock. */
function releaseLock(file: string, token: string): void {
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
    if (!linked || !current || linked.ino !== observed.ino || current.ino !== observed.ino) {
      fs.rmSync(claim, { force: true });
      return undefined;
    }
    fs.renameSync(claim, file);
  } catch (error) {
    fs.rmSync(claim, { force: true });
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined; // Another waiter adopted the claim first.
  } finally {
    fs.rmSync(witness, { force: true });
  }
  return () => releaseLock(file, token);
}

/** A claim left by a crashed breaker can be renamed into place once it too is stale. */
function adoptStaleClaim(file: string, observed: fs.Stats): (() => void) | undefined {
  const claim = claimFile(file, observed);
  const claimed = fs.statSync(claim, { throwIfNoEntry: false });
  if (!claimed || Date.now() - claimed.mtimeMs <= LOCK_STALE_MS) return undefined;
  const token = readLockToken(claim);
  if (!token) return undefined;
  const current = fs.statSync(file, { throwIfNoEntry: false });
  if (current?.ino !== observed.ino) return undefined;
  try {
    // The claim is older than the stale threshold, so it is refreshed before it becomes
    // the lock; otherwise the adopted lock looks stale and a waiter takes it at once.
    const now = new Date();
    fs.utimesSync(claim, now, now);
    fs.renameSync(claim, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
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
  return createClaim(file, observed, token)
    ? installClaim(file, observed, token)
    : adoptStaleClaim(file, observed);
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
  const known = new Set(entries.map(entry => `${entry.key}.mp3`));
  for (const name of fs.readdirSync(directory)) {
    if (name.endsWith(".mp3") && !known.has(name)) fs.rmSync(path.join(directory, name), { force: true });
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
    for (const entry of evicted) fs.rmSync(audioFile(store.directory, entry.key), { force: true });
    writeIndex(store.directory, entries);
    pruneOrphanAudio(store.directory, entries);
  } finally {
    release();
  }
}
