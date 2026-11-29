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

const directories: string[] = [];
after(() => { for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true }); });

const BASE: ReferenceAudioIdentity = { voice: "zh-CN-YunxiNeural", text: "你好", pronunciation: "ni 3 hao 3" };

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

test("the cache key changes with the voice, the text and the pronunciation, each on its own", () => {
  const keys = [
    referenceAudioKey(BASE),
    referenceAudioKey({ ...BASE, voice: "zh-CN-XiaoxiaoNeural" }),
    referenceAudioKey({ ...BASE, text: "你号" }),
    referenceAudioKey({ ...BASE, pronunciation: "ni3 hao3" }),
  ];
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(referenceAudioKey({ ...BASE }), keys[0]);
});

test("the cache key cannot be forged by moving text between the fields", () => {
  assert.notEqual(
    referenceAudioKey({ voice: "a", text: "bc", pronunciation: "d" }),
    referenceAudioKey({ voice: "ab", text: "c", pronunciation: "d" }),
  );
});

test("audio cached for one identity is a miss for an identity differing only in voice, text or pronunciation", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-cache-"));
  directories.push(directory);
  await writeCachedReferenceAudio({
    directory, key: referenceAudioKey(BASE), audio: new Uint8Array([1, 2, 3]), contentType: "audio/mpeg",
  });

  assert.deepEqual(readCachedReferenceAudio(directory, referenceAudioKey(BASE)), {
    audio: new Uint8Array([1, 2, 3]), contentType: "audio/mpeg",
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
