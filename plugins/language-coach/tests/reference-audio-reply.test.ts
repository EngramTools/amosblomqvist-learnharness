import assert from "node:assert/strict";
import { test } from "node:test";
import { readReferenceAudio } from "../src/reference-audio-player.ts";

const OK = { status: "ok", audioBase64: "AAEC", contentType: "audio/mpeg", voice: "zh-CN-YunxiNeural", cached: false };

test("a complete ok reply is read field for field, dropping unknown fields", () => {
  assert.deepEqual(readReferenceAudio({ ...OK, extra: "ignored" }), OK);
});

test("an unavailable reply keeps its reason", () => {
  assert.deepEqual(readReferenceAudio({ status: "unavailable", reason: "No key." }), { status: "unavailable", reason: "No key." });
});

test("a reply that is not an object, or lacks a usable field, is unreadable", () => {
  const unreadable = /could not be read/;
  for (const value of [null, "ok", [OK], {}, { status: "unavailable" }, { ...OK, status: "pending" }]) {
    assert.throws(() => readReferenceAudio(value), unreadable);
  }
  for (const field of ["audioBase64", "contentType", "voice", "cached"]) {
    assert.throws(() => readReferenceAudio({ ...OK, [field]: undefined }), unreadable, field);
  }
  assert.throws(() => readReferenceAudio({ ...OK, audioBase64: "" }), unreadable);
  assert.throws(() => readReferenceAudio({ ...OK, cached: "false" }), unreadable);
});
