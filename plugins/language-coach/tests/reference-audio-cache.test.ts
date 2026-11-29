import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  readCachedReferenceAudio,
  referenceAudioKey,
  writeCachedReferenceAudio,
  type ReferenceAudioIdentity,
} from "../src/reference-audio-cache.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true }); });

const BASE: ReferenceAudioIdentity = { voice: "zh-CN-YunxiNeural", text: "你好", pronunciation: "ni 3 hao 3" };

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
