import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  acquireIndexLock,
  readCachedReferenceAudio,
  referenceAudioKey,
  writeCachedReferenceAudio,
  type ReferenceAudioIdentity,
} from "../src/reference-audio-cache.ts";
import { REFERENCE_OUTPUT_FORMAT } from "../src/reference-tts.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true }); });

const BASE: ReferenceAudioIdentity = {
  voice: "zh-CN-YunxiNeural",
  text: "你好",
  pronunciation: "ni 3 hao 3",
  outputFormat: REFERENCE_OUTPUT_FORMAT,
};

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CACHE_MODULE = new URL("../src/reference-audio-cache.ts", import.meta.url).href;

const CONTENDER_SOURCE = `
import fs from "node:fs";
import path from "node:path";
import { acquireIndexLock } from ${JSON.stringify(CACHE_MODULE)};

const directory = process.env.LOCK_DIRECTORY;
const holder = path.join(directory, "holder");
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let violations = 0;

process.on("message", async () => {
  const release = await acquireIndexLock(directory);
  try {
    try {
      fs.mkdirSync(holder);
    } catch (error) {
      if (error.code === "EEXIST") violations += 1;
      else throw error;
    }
    // A real hold is required: fake timers cannot coordinate separate processes.
    await sleep(1);
    fs.rmSync(holder, { recursive: true, force: true });
  } finally {
    release();
  }
  process.send(violations);
});
process.send("ready");
`;

type Contender = {
  child: ChildProcess;
  next: () => Promise<string>;
};

function spawnContender(directory: string): Contender {
  const child = fork(path.join(directory, "contender.mjs"), {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, LOCK_DIRECTORY: directory },
    execArgv: ["--import", "tsx"],
  });
  const received: string[] = [];
  const waiting: { resolve: (message: string) => void; reject: (error: Error) => void }[] = [];
  child.on("message", message => {
    const waiter = waiting.shift();
    if (waiter) waiter.resolve(String(message));
    else received.push(String(message));
  });
  child.on("exit", (code, signal) => {
    const error = new Error(`lock contender exited (${code ?? signal}).`);
    for (const waiter of waiting.splice(0)) waiter.reject(error);
  });
  return {
    child,
    next: () => {
      const message = received.shift();
      if (message !== undefined) return Promise.resolve(message);
      const { promise, resolve, reject } = Promise.withResolvers<string>();
      waiting.push({ resolve, reject });
      return promise;
    },
  };
}

function markDeadLock(lock: string, round: number, abandoned: Date): void {
  fs.rmSync(lock, { force: true });
  fs.writeFileSync(lock, `crashed-writer-${round}`);
  fs.utimesSync(lock, abandoned, abandoned);
}

async function playRound(contenders: Contender[], lock: string, round: number, abandoned: Date): Promise<number> {
  markDeadLock(lock, round, abandoned);
  for (const contender of contenders) contender.child.send({ round });
  const counts = await Promise.all(contenders.map(contender => contender.next()));
  return counts.reduce((violations, count) => violations + Number(count), 0);
}

test("the cache key changes with the voice, the text, the pronunciation and the output format, each on its own", () => {
  const keys = [
    referenceAudioKey(BASE),
    referenceAudioKey({ ...BASE, voice: "zh-CN-XiaoxiaoNeural" }),
    referenceAudioKey({ ...BASE, text: "你号" }),
    referenceAudioKey({ ...BASE, pronunciation: "ni3 hao3" }),
    referenceAudioKey({ ...BASE, outputFormat: "audio-24khz-48kbitrate-mono-mp3" }),
  ];
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(referenceAudioKey({ ...BASE }), keys[0]);
});

test("the cache key cannot be forged by moving text between the fields", () => {
  const withFormat = (identity: Omit<ReferenceAudioIdentity, "outputFormat">) => ({
    ...identity,
    outputFormat: REFERENCE_OUTPUT_FORMAT,
  });
  assert.notEqual(
    referenceAudioKey(withFormat({ voice: "a", text: "bc", pronunciation: "d" })),
    referenceAudioKey(withFormat({ voice: "ab", text: "c", pronunciation: "d" })),
  );
});

test("audio cached for one identity is a miss for an identity differing only in voice, text or pronunciation", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-cache-"));
  directories.push(directory);
  await writeCachedReferenceAudio({
    directory, key: referenceAudioKey(BASE), audio: new Uint8Array([1, 2, 3]), contentType: "audio/wav",
  });

  assert.deepEqual(readCachedReferenceAudio(directory, referenceAudioKey(BASE)), {
    audio: new Uint8Array([1, 2, 3]), contentType: "audio/wav",
  });
  for (const changed of [{ voice: "zh-CN-XiaoxiaoNeural" }, { text: "你号" }, { pronunciation: "ni3 hao3" }]) {
    assert.equal(readCachedReferenceAudio(directory, referenceAudioKey({ ...BASE, ...changed })), undefined);
  }
});

test("adopted stale-claim release does not delete a lock taken over by another writer", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-lock-adopt-"));
  directories.push(directory);
  const lock = path.join(directory, ".index.lock");
  const abandoned = new Date(Date.now() - 60_000);

  fs.writeFileSync(lock, "stale-holder");
  fs.utimesSync(lock, abandoned, abandoned);
  const observed = fs.statSync(lock);
  const claim = `${lock}.${observed.ino}.takeover`;
  fs.writeFileSync(claim, "adopter-token");
  fs.utimesSync(claim, abandoned, abandoned);

  const release = await acquireIndexLock(directory);
  fs.writeFileSync(lock, "innocent-bystander");
  release();
  assert.equal(fs.existsSync(lock), true);
  assert.equal(fs.readFileSync(lock, "utf8").trim(), "innocent-bystander");
});

test("an adopted stale claim installs a fresh lock, so a waiter cannot take it over", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-lock-fresh-"));
  directories.push(directory);
  const lock = path.join(directory, ".index.lock");
  const abandoned = new Date(Date.now() - 60_000);

  fs.writeFileSync(lock, "stale-holder");
  fs.utimesSync(lock, abandoned, abandoned);
  const observed = fs.statSync(lock);
  const claim = `${lock}.${observed.ino}.takeover`;
  fs.writeFileSync(claim, "adopter-token");
  fs.utimesSync(claim, abandoned, abandoned);

  const release = await acquireIndexLock(directory);
  try {
    assert.ok(Date.now() - fs.statSync(lock).mtimeMs < 30_000, "the adopted lock must not look stale");
    await assert.rejects(() => acquireIndexLock(directory), /locked by another writer/);
  } finally {
    release();
  }
});

test("installClaim does not clobber a fresh lock that replaced the stale inode", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-lock-install-"));
  directories.push(directory);
  const lock = path.join(directory, ".index.lock");
  const abandoned = new Date(Date.now() - 60_000);
  fs.writeFileSync(lock, "stale-holder");
  fs.utimesSync(lock, abandoned, abandoned);

  let witnessed = false;
  const realLink = fs.linkSync.bind(fs);
  t.mock.method(fs, "linkSync", (target: string, link: string) => {
    realLink(target, link);
    if (target === lock && String(link).includes(".witness")) {
      witnessed = true;
      fs.rmSync(lock, { force: true });
      fs.writeFileSync(lock, "fresh-owner");
    }
  });

  const acquirePromise = acquireIndexLock(directory);
  for (let i = 0; i < 200 && !witnessed; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(witnessed, true);
  assert.equal(fs.readFileSync(lock, "utf8").trim(), "fresh-owner");

  t.mock.restoreAll();
  fs.rmSync(lock, { force: true });
  const release = await acquirePromise;
  release();
});

/** Runs `step` once, right before the adopter's last pre-rename step on the observed lock. */
function interceptLockInstall(t: { mock: { method: (...args: never[]) => unknown } }, lock: string, step: () => void): () => boolean {
  let fired = false;
  const once = () => {
    if (fired) return;
    fired = true;
    step();
  };
  const realLink = fs.linkSync.bind(fs);
  const realUtimes = fs.utimesSync.bind(fs);
  (t.mock.method as (object: unknown, name: string, impl: unknown) => unknown)(fs, "linkSync", (target: string, link: string) => {
    if (target === lock && String(link).includes(".witness")) once();
    realLink(target, link);
  });
  // Before the claim was installed through the witness checks, adoption refreshed the claim here.
  (t.mock.method as (object: unknown, name: string, impl: unknown) => unknown)(fs, "utimesSync", (target: string, atime: Date, mtime: Date) => {
    if (String(target).endsWith(".takeover")) once();
    realUtimes(target, atime, mtime);
  });
  return () => fired;
}

async function staleLockWithStaleClaim(name: string): Promise<{ directory: string; lock: string }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), name));
  directories.push(directory);
  const lock = path.join(directory, ".index.lock");
  const abandoned = new Date(Date.now() - 60_000);
  fs.writeFileSync(lock, "stale-holder");
  fs.utimesSync(lock, abandoned, abandoned);
  const claim = `${lock}.${fs.statSync(lock).ino}.takeover`;
  fs.writeFileSync(claim, "dead-breaker-token");
  fs.utimesSync(claim, abandoned, abandoned);
  return { directory, lock };
}

test("adopting a stale claim does not clobber a lock that a fresh owner took meanwhile", async (t) => {
  const { directory, lock } = await staleLockWithStaleClaim("language-coach-lock-adopt-race-");
  const fired = interceptLockInstall(t, lock, () => {
    fs.rmSync(lock, { force: true });
    fs.writeFileSync(lock, "fresh-owner");
  });

  const acquirePromise = acquireIndexLock(directory);
  for (let i = 0; i < 200 && !fired(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fired(), true);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(fs.readFileSync(lock, "utf8").trim(), "fresh-owner");

  t.mock.restoreAll();
  fs.rmSync(lock, { force: true });
  (await acquirePromise)();
});

test("a lock whose inode is unchanged but whose mtime moved is not taken over", async (t) => {
  const { directory, lock } = await staleLockWithStaleClaim("language-coach-lock-mtime-");
  fs.rmSync(`${lock}.${fs.statSync(lock).ino}.takeover`, { force: true });
  const fired = interceptLockInstall(t, lock, () => {
    const now = new Date();
    fs.utimesSync(lock, now, now);
  });

  const acquirePromise = acquireIndexLock(directory);
  for (let i = 0; i < 200 && !fired(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fired(), true);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(fs.readFileSync(lock, "utf8").trim(), "stale-holder");

  t.mock.restoreAll();
  fs.rmSync(lock, { force: true });
  (await acquirePromise)();
});

test("a holder whose lock went stale leaves it in place on release", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-lock-stale-release-"));
  directories.push(directory);
  const lock = path.join(directory, ".index.lock");
  const release = await acquireIndexLock(directory);
  const abandoned = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, abandoned, abandoned);
  release();
  assert.equal(fs.existsSync(lock), true);
});

test("a stale holder releasing and a new writer acquiring between the witness check and the rename leave one holder", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-lock-release-window-"));
  directories.push(directory);
  const lock = path.join(directory, ".index.lock");
  const releaseStaleHolder = await acquireIndexLock(directory);
  const abandoned = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, abandoned, abandoned);

  let staged = false;
  let newWriterAcquired = false;
  const realRename = fs.renameSync.bind(fs);
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!staged && String(from).endsWith(".takeover") && to === lock) {
      staged = true;
      releaseStaleHolder();
      try {
        fs.writeFileSync(lock, "new-writer", { flag: "wx" });
        newWriterAcquired = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    realRename(from, to);
  });

  const release = await acquireIndexLock(directory);
  t.mock.restoreAll();
  try {
    assert.equal(staged, true);
    assert.equal(newWriterAcquired, false, "the new writer must not hold the lock the takeover then replaces");
    assert.notEqual(fs.readFileSync(lock, "utf8").trim(), "new-writer");
  } finally {
    release();
  }
});

test("a breaker resuming after another waiter installed and a third linked a claim does not become a second holder", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-lock-paused-breaker-"));
  directories.push(directory);
  const lock = path.join(directory, ".index.lock");
  const abandoned = new Date(Date.now() - 60_000);
  fs.writeFileSync(lock, "stale-holder");
  fs.utimesSync(lock, abandoned, abandoned);

  let staged = false;
  const realRename = fs.renameSync.bind(fs);
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!staged && String(from).endsWith(".takeover") && to === lock) {
      // The breaker was paused past the stale threshold right here: a second waiter installed
      // its own lock, then a third waiter linked a claim under the name the breaker renames.
      staged = true;
      fs.rmSync(lock, { force: true });
      fs.writeFileSync(lock, "second-waiter");
      fs.writeFileSync(from, "third-waiter-claim");
    }
    realRename(from, to);
  });

  let breakerHolds = false;
  const acquirePromise = acquireIndexLock(directory).then(release => {
    breakerHolds = true;
    return release;
  });
  for (let i = 0; i < 200 && !staged; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(staged, true);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(breakerHolds, false, "the resumed breaker must not hold a lock it did not install");

  t.mock.restoreAll();
  fs.rmSync(lock, { force: true });
  (await acquirePromise)();
});

const KILLED_BREAKER_SOURCE = `
import fs from "node:fs";
import { acquireIndexLock } from ${JSON.stringify(CACHE_MODULE)};

const renameSync = fs.renameSync.bind(fs);
fs.renameSync = (from, to) => {
  if (String(from).endsWith(".takeover") && String(to).endsWith(".index.lock")) process.kill(process.pid, "SIGKILL");
  return renameSync(from, to);
};
await acquireIndexLock(process.env.LOCK_DIRECTORY);
`;

test("a breaker SIGKILLed between its claim and the rename never lets two writers hold the lock", { timeout: 120_000 }, async () => {
  const processes = 6;
  const rounds = 12;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-lock-kill-"));
  directories.push(directory);
  fs.writeFileSync(path.join(directory, "contender.mjs"), CONTENDER_SOURCE);
  fs.writeFileSync(path.join(directory, "breaker.mjs"), KILLED_BREAKER_SOURCE);
  const contenders = Array.from({ length: processes }, () => spawnContender(directory));
  try {
    assert.deepEqual(
      await Promise.all(contenders.map(contender => contender.next())),
      Array.from({ length: processes }, () => "ready"),
    );
    const lock = path.join(directory, ".index.lock");
    const abandoned = new Date(Date.now() - 60_000);
    let violations = 0;
    for (let round = 0; round < rounds; round += 1) {
      markDeadLock(lock, round, abandoned);
      const breaker = fork(path.join(directory, "breaker.mjs"), {
        cwd: PLUGIN_ROOT,
        env: { ...process.env, LOCK_DIRECTORY: directory },
        execArgv: ["--import", "tsx"],
      });
      const { promise, resolve } = Promise.withResolvers<string | null>();
      breaker.on("exit", (_code, signal) => resolve(signal));
      assert.equal(await promise, "SIGKILL");
      const claims = fs.readdirSync(directory).filter(name => name.endsWith(".takeover"));
      assert.equal(claims.length, 1, "the killed breaker leaves its claim behind");
      for (const claim of claims) fs.utimesSync(path.join(directory, claim), abandoned, abandoned);
      for (const contender of contenders) contender.child.send({ round });
      const counts = await Promise.all(contenders.map(contender => contender.next()));
      violations += counts.reduce((sum, count) => sum + Number(count), 0);
    }
    assert.equal(violations, 0);
  } finally {
    for (const contender of contenders) contender.child.kill();
  }
});

test("eight processes take over a dead-holder lock without mutual-exclusion violations", { timeout: 120_000 }, async () => {
  const processes = 8;
  const rounds = 120;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-lock-race-"));
  directories.push(directory);
  fs.writeFileSync(path.join(directory, "contender.mjs"), CONTENDER_SOURCE);
  const contenders = Array.from({ length: processes }, () => spawnContender(directory));
  try {
    assert.deepEqual(
      await Promise.all(contenders.map(contender => contender.next())),
      Array.from({ length: processes }, () => "ready"),
    );

    const lock = path.join(directory, ".index.lock");
    const abandoned = new Date(Date.now() - 60_000);
    let violations = 0;
    for (let round = 0; round < rounds; round += 1) {
      violations += await playRound(contenders, lock, round, abandoned);
    }
    assert.equal(violations, 0);
  } finally {
    for (const contender of contenders) contender.child.kill();
  }
});
