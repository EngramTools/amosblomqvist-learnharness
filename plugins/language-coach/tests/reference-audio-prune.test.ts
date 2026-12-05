import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { AssessmentResult, SyllableTiming } from "../src/judge-types.ts";
import {
  readCachedReferenceAudio,
  referenceAudioKey,
  referenceTimingsFile,
  REFERENCE_AUDIO_FILE_EXTENSION,
  writeCachedReferenceAudio,
  type ReferenceAudioIdentity,
} from "../src/reference-audio-cache.ts";
import { resolveReferenceTimings } from "../src/reference-timings.ts";
import { REFERENCE_OUTPUT_FORMAT } from "../src/reference-tts.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true }); });

const AUDIO: ReferenceAudioIdentity = {
  voice: "zh-CN-YunxiNeural",
  text: "你好",
  pronunciation: "ni 3 hao 3",
  outputFormat: REFERENCE_OUTPUT_FORMAT,
};
const ORPHAN: ReferenceAudioIdentity = { ...AUDIO, text: "再见", pronunciation: "zai 4 jian 4" };
const OTHER: ReferenceAudioIdentity = { ...AUDIO, text: "谢谢", pronunciation: "xie 4 xie 4" };

function cacheDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-prune-"));
  directories.push(directory);
  return directory;
}

async function store(directory: string, identity: ReferenceAudioIdentity, audio: Uint8Array): Promise<string> {
  const key = referenceAudioKey(identity);
  await writeCachedReferenceAudio({ directory, key, audio, contentType: "audio/wav" });
  return key;
}

function writeTimings(directory: string, key: string, judge: string, timings: SyllableTiming[] | null): string {
  const filename = referenceTimingsFile(directory, key, judge);
  fs.writeFileSync(filename, JSON.stringify({ timings }) + "\n");
  return filename;
}

function assessmentWith(timings: readonly SyllableTiming[]): AssessmentResult {
  return {
    status: "ok",
    words: [],
    scores: { accuracy: 80 },
    syllables: timings.map(({ start, end }) => ({ syllable: "好", pinyin: "hao3", score: 80, start, end })),
  };
}

test("pruning removes legacy mp3 files and orphan timing sidecars but keeps a matching audio and timing pair", async () => {
  const directory = cacheDirectory();
  const survivor = await store(directory, AUDIO, new Uint8Array([1]));
  const survivorTimings = writeTimings(directory, survivor, "azure", [{ start: 0, end: 0.5 }]);
  const legacyMp3 = path.join(directory, "legacy-reference.mp3");
  fs.writeFileSync(legacyMp3, "old audio");
  const orphanTimings = writeTimings(directory, referenceAudioKey(ORPHAN), "toneperfect", null);

  await store(directory, OTHER, new Uint8Array([2]));

  assert.equal(fs.existsSync(legacyMp3), false);
  assert.equal(fs.existsSync(orphanTimings), false);
  assert.equal(fs.existsSync(path.join(directory, `${survivor}.${REFERENCE_AUDIO_FILE_EXTENSION}`)), true);
  assert.equal(fs.existsSync(survivorTimings), true);
});

test("re-synthesizing a cached clip drops timings that belonged to the previous audio", async () => {
  const directory = cacheDirectory();
  const key = await store(directory, AUDIO, new Uint8Array([1]));
  const staleSidecar = writeTimings(directory, key, "azure", [{ start: 0.01, end: 0.02 }]);
  const newAudio = new Uint8Array([9, 9]);
  const freshTimings: SyllableTiming[] = [{ start: 0.3, end: 0.4 }, { start: 0.4, end: 0.6 }];

  await writeCachedReferenceAudio({ directory, key, audio: newAudio, contentType: "audio/wav" });

  assert.deepEqual(readCachedReferenceAudio(directory, key)?.audio, newAudio);
  assert.equal(fs.existsSync(staleSidecar), false, "the old timings must not survive the new audio");
  let assessments = 0;
  const timings = await resolveReferenceTimings(newAudio, {
    text: AUDIO.text,
    locale: "zh-CN",
    voice: AUDIO.voice,
    pronunciation: AUDIO.pronunciation,
    cacheDirectory: directory,
    judge: "azure",
    judgeClient: {
      assess: async () => {
        assessments += 1;
        return assessmentWith(freshTimings);
      },
    },
  });
  assert.equal(assessments, 1);
  assert.deepEqual(timings, freshTimings);
});
