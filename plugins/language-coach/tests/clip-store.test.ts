import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { readRecording } from "../src/audio-input.ts";
import { readClip, readPitch, saveClip, storePitch } from "../src/clip-store.ts";
import type { ReadAloudResult } from "../src/read-aloud-contract.ts";
import { clipSaver, mountRecordingEditor } from "../src/recording-editor.ts";
import type { SpokenReviewObservation } from "../src/spoken-review-contract.ts";
import type { WordReviewObservation } from "../src/word-review-contract.ts";
import { mountResultPitch } from "../src/read-aloud-pitch-view.ts";
import { encodeWav16kMono } from "../src/wav-encoder.ts";
import { installCapture, settle } from "./support/fake-capture.ts";
import { backendFixture, englishDrill, RECORDING, START, tempDirectory, twoWeakDrills } from "./support/spoken-review-fixture.ts";
import { wordReviewFixture, writeLearner } from "./support/word-review-fixture.ts";

/** Four seconds of audio: far over the size limit below if it ever reached a message. */
const LONG_CLIP = Buffer.from(encodeWav16kMono(new Float32Array(64_000).fill(0.25), 16_000)).toString("base64");

async function saved(call: (name: string, input?: unknown) => Promise<unknown>): Promise<string> {
  // save-clip's reply shape is what the assertions below go on to use.
  const reply = await call("save-clip", { wavBase64: LONG_CLIP }) as { ref: string };
  return reply.ref;
}

/** What the host serialises for the model: the answer or submission beside its graded outcome. */
function assertModelSafe(message: unknown): void {
  const json = JSON.stringify(message);
  assert.match(json, /clip:[a-f0-9]{64}/);
  assert.ok(!json.includes(LONG_CLIP.slice(0, 200)), "no base64 audio");
  assert.ok(json.length < 5000, `${json.length} characters`);
}

test("a graded read-aloud drill and a spoken review carry only the clip reference", async () => {
  let now = START;
  const backend = backendFixture({ now: () => now, assessment: () => englishDrill(30) });
  const recording = await saved(backend.call);
  const payload = { text: "think", language: "en-US" as const };
  const result = await backend.question.gradeAnswer!({
    chatId: "c", questionId: "q", variant: "teach", contractVersion: 1, signal: new AbortController().signal,
    input: { type: "check", nodeId: "n", question: "Read this aloud.", payload }, answer: { recording },
  });
  const graded = result as ReadAloudResult;
  assert.equal(graded.status, "ok");
  assertModelSafe({ answer: { recording }, grading: { result } });

  await twoWeakDrills(backend, payload, START, value => { now = value; });
  now = START + 3 * 24 * 60 * 60_000;
  const review = await backend.process({ language: "en-US", kind: "phoneme", sound: "θ", text: "think" }, { recording });
  const reviewed = review as SpokenReviewObservation;
  assert.equal(reviewed.result.status, "ok");
  assertModelSafe({ submission: { recording }, processing: { result: review } });
  backend.cleanup();
});

test("a say-word review carries only the clip reference", async () => {
  const backend = wordReviewFixture({ now: () => START });
  writeLearner(backend.dataDirectory, "en-US", [{ word: "think", status: "learning" }]);
  const recording = await saved(backend.call);
  const observation = await backend.process({ language: "en-US", headword: "think", direction: "say-word" }, { recording });
  const said = observation as WordReviewObservation;
  assert.equal(said.result?.status, "ok");
  assertModelSafe({ submission: { recording }, processing: { result: observation } });
  backend.cleanup();
});

test("save-clip keeps the recording bounds and writes private files", async () => {
  const backend = backendFixture({ now: () => START, assessment: () => englishDrill(90) });
  await assert.rejects(backend.call("save-clip", { wavBase64: "" }), /empty/);
  await assert.rejects(backend.call("save-clip", { wavBase64: "A".repeat(2_000_000) }), /30-second limit/);
  const ref = await saved(backend.call);
  const file = path.join(backend.directory, "clips", `${ref.slice("clip:".length)}.wav`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(Buffer.from(readRecording({ recording: ref }, backend.directory)).toString("base64"), LONG_CLIP);
  assert.equal(Buffer.from(readRecording({ recording: RECORDING }, backend.directory)).toString("base64"), RECORDING, "old base64 answers still decode");
  backend.cleanup();
});

test("malformed, traversing and unknown references are rejected", async () => {
  const directory = tempDirectory();
  fs.writeFileSync(path.join(directory, "settings.json"), "{}");
  for (const recording of ["clip:../settings.json", `clip:../${"a".repeat(64)}`, `clip:${"A".repeat(64)}`, "file:/etc/passwd", "clip:"]) {
    assert.throws(() => readRecording({ recording }, directory), /reference is not valid/, recording);
  }
  assert.throws(() => readRecording({ recording: `clip:${"a".repeat(64)}` }, directory), /no longer stored/);
  assert.throws(() => readPitch(directory, "pitch:../../settings"), /reference is not valid/);
});

/** Date one stored file, so which is oldest does not depend on the file system's clock. */
function age(directory: string, name: string, seconds: number): void {
  fs.utimesSync(path.join(directory, "clips", name), seconds, seconds);
}

test("a draft recording stays readable after many newer clips are saved", () => {
  const directory = tempDirectory();
  const draft = saveClip(directory, new Uint8Array([42]), 64);
  age(directory, `${draft.slice("clip:".length)}.wav`, 1);
  for (let i = 0; i < 65; i++) saveClip(directory, new Uint8Array([i]), 64, [draft]);
  assert.equal(readClip(directory, draft)[0], 42);
});

test("referenced-clips.json keeps draft recordings across later saves", () => {
  const directory = tempDirectory();
  const pinned = saveClip(directory, new Uint8Array([1]), 1);
  age(directory, `${pinned.slice("clip:".length)}.wav`, 1);
  fs.writeFileSync(path.join(directory, "referenced-clips.json"), JSON.stringify([pinned]));
  saveClip(directory, new Uint8Array([2]), 1);
  assert.equal(readClip(directory, pinned)[0], 1);
});

test("clips are pruned oldest first once they pass the size limit, never the one just saved", () => {
  const directory = tempDirectory();
  const save = (byte: number, seconds: number) => {
    const ref = saveClip(directory, new Uint8Array(10).fill(byte), 25);
    age(directory, `${ref.slice("clip:".length)}.wav`, seconds);
    return ref;
  };
  const first = save(1, 1);
  const second = save(2, 2);
  const third = save(3, 3);
  assert.throws(() => readClip(directory, first), /no longer stored/);
  assert.equal(readClip(directory, second).length, 10);
  assert.equal(readClip(directory, third).length, 10);
  const oversized = saveClip(directory, new Uint8Array(30), 25);
  assert.equal(readClip(directory, oversized).length, 30);
  assert.throws(() => readClip(directory, third), /no longer stored/);
});

test("only the newest pitch files are kept", () => {
  const directory = tempDirectory();
  const [first, second, third] = [1, 2, 3].map(value => {
    const stored = storePitch(directory, { mode: "phrase", learner: [value] }, 2);
    assert.ok(stored.mode === "stored");
    age(directory, `${stored.ref.slice("pitch:".length)}.pitch.json`, value);
    return stored.ref;
  });
  assert.equal(readPitch(directory, first!).mode, "unavailable");
  assert.equal(readPitch(directory, second!).mode, "phrase");
  assert.equal(readPitch(directory, third!).mode, "phrase");
});

test("a damaged pitch file reads as unavailable", () => {
  const directory = tempDirectory();
  const stored = storePitch(directory, { mode: "phrase", learner: [1] });
  assert.ok(stored.mode === "stored");
  const file = path.join(directory, "clips", `${stored.ref.slice("pitch:".length)}.pitch.json`);
  for (const damaged of ["null", '{"mode":"syllables","syllables":[{"pinyin":"nǐ"}]}']) {
    fs.writeFileSync(file, damaged);
    assert.equal(readPitch(directory, stored.ref).mode, "unavailable", damaged);
  }
});

test("stored pitch draws once loaded, and missing data says it is unavailable", async () => {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const directory = tempDirectory();
  const stored = storePitch(directory, { mode: "phrase", learner: [1, 2, 3] });
  assert.ok(stored.mode === "stored");
  const load = async (_operation: string, input?: unknown) => {
    const request = input as { ref: string };
    return readPitch(directory, request.ref);
  };
  const drawn = mountResultPitch(document, stored, load);
  const gone = mountResultPitch(document, { mode: "stored", ref: `pitch:${"0".repeat(64)}` }, load);
  await settle();
  assert.equal(drawn.querySelectorAll(".lh-coach-pitch__learner").length, 1);
  assert.match(gone.querySelector(".lh-coach-pitch__note")?.textContent ?? "", /no longer stored/);
});

/** A recorder whose saves are settled by hand, driven through the fake microphone. */
function editor() {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  const published: (string | undefined)[] = [];
  const saves: PromiseWithResolvers<unknown>[] = [];
  const handle = mountRecordingEditor(container, {
    active: true,
    onChange: recording => published.push(recording),
    save: clipSaver(() => {
      const pending = Promise.withResolvers<unknown>();
      saves.push(pending);
      return pending.promise;
    }),
  });
  const capture = installCapture();
  const record = async () => {
    container.querySelector<HTMLButtonElement>(".lh-coach-read-aloud-editor__record")!.click();
    await settle();
    capture.speak(400);
    container.querySelector<HTMLButtonElement>(".lh-coach-read-aloud-editor__stop")!.click();
    await settle();
  };
  return { container, published, saves, handle, record, restore: capture.restore };
}

test("the answer is not ready until the save succeeds, and a failed save can be recorded again", async t => {
  const f = editor();
  t.after(f.restore);
  await f.record();
  assert.equal(f.published.at(-1), undefined);
  assert.match(f.container.textContent ?? "", /Saving/);
  f.saves[0]!.reject(new Error("disk full"));
  await settle();
  assert.equal(f.published.at(-1), undefined);
  assert.match(f.container.textContent ?? "", /could not be saved\. Record it again/);
  await f.record();
  f.saves[1]!.resolve({ ref: "clip:second" });
  await settle();
  assert.equal(f.published.at(-1), "clip:second");
  f.handle.dispose();
});

test("a save that resolves after a re-record, a host update or disposal is ignored", async t => {
  const f = editor();
  t.after(f.restore);
  await f.record();
  await f.record();
  f.saves[1]!.resolve({ ref: "clip:newer" });
  f.saves[0]!.resolve({ ref: "clip:older" });
  await settle();
  assert.equal(f.published.at(-1), "clip:newer");

  await f.record();
  f.handle.update({ recording: "clip:restored", active: true });
  f.saves[2]!.resolve({ ref: "clip:late" });
  await settle();
  assert.ok(!f.published.includes("clip:late"));
  assert.match(f.container.textContent ?? "", /recording is ready/);

  await f.record();
  const count = f.published.length;
  f.handle.dispose();
  f.saves[3]!.resolve({ ref: "clip:disposed" });
  await settle();
  assert.equal(f.published.length, count);
});
