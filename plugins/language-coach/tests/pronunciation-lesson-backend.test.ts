import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Compile } from "typebox/compile";
import type { PluginBackendContext, PluginQuestionTypeDefinition } from "learnharness-plugin-api";
import { activate } from "../src/backend.ts";
import { definition, pronunciationLessonInstructions } from "../src/pronunciation-lesson-contract.ts";
import { generateLessonPairs } from "../src/pronunciation-pairs.ts";

const question = Compile(definition.questionSchema);
const answer = Compile(definition.answerSchema);

test("activation registers the pronunciation lesson teach tool and instructions", () => {
  const types = new Map<string, PluginQuestionTypeDefinition>();
  const instructions: string[] = [];
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-lesson-backend-"));
  const cleanup = activate({
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle() { return () => {}; },
    registerQuestionType(value: PluginQuestionTypeDefinition) {
      types.set(value.id, value);
      return () => { types.delete(value.id); };
    },
    registerInstructions(contribution: { text: string }) {
      instructions.push(contribution.text);
      return () => {};
    },
    registerProblemType() { return () => {}; },
    registerTools() { return () => {}; },
  } as unknown as PluginBackendContext);
  try {
    const lesson = types.get("pronunciation-lesson");
    assert.ok(lesson);
    assert.equal(lesson?.teach?.toolName, "pronunciation_lesson");
    assert.equal(lesson?.contractVersion, 1);
    assert.ok(instructions.join(" ").includes(pronunciationLessonInstructions));
    assert.match(instructions.join(" "), /th-s/);
    assert.match(instructions.join(" "), /tone-4-neutral/);
  } finally {
    cleanup();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("schemas accept a valid lesson payload and a done answer", () => {
  assert.equal(question.Check({ language: "en-US", contrast: "l-r" }), true);
  assert.equal(question.Check({ language: "zh-CN", contrast: "tone-2-3" }), true);
  assert.equal(question.Check({ language: "en-US", contrast: "bad" }), false);
  assert.equal(answer.Check({ done: true }), true);
});

test("validateQuestion rejects a contrast that does not match the language", () => {
  const lesson = definition;
  const errors = lesson.validateQuestion?.({
    chatId: "c",
    variant: "teach",
    contractVersion: 1,
    input: { type: "check", nodeId: "n", question: "Listen.", payload: { language: "en-US", contrast: "tone-2-3" } },
  });
  assert.deepEqual(errors, ["Contrast tone-2-3 does not match language en-US."]);
});

function activateWithHandlers() {
  const handlers = new Map<string, (input: unknown) => unknown>();
  const disposed: string[] = [];
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-lesson-pairs-"));
  const cleanup = activate({
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(operation: string, handler: (input: unknown) => unknown) {
      handlers.set(operation, handler);
      return () => { disposed.push(operation); };
    },
    registerQuestionType() { return () => {}; },
    registerInstructions() { return () => {}; },
    registerProblemType() { return () => {}; },
    registerTools() { return () => {}; },
  } as unknown as PluginBackendContext);
  const done = () => { cleanup(); fs.rmSync(dataDirectory, { recursive: true, force: true }); };
  return { handlers, disposed, done };
}

test("the get-lesson-pairs handle generates the card pairs in the backend", () => {
  const f = activateWithHandlers();
  try {
    const result = f.handlers.get("get-lesson-pairs")!({ language: "en-US", contrast: "l-r" }) as ReturnType<typeof generateLessonPairs>;
    assert.deepEqual(result, generateLessonPairs("en-US", "l-r"));
    assert.ok(result.pairs.length >= 4);
    const tone = f.handlers.get("get-lesson-pairs")!({ language: "zh-CN", contrast: "tone-4-neutral" }) as ReturnType<typeof generateLessonPairs>;
    assert.deepEqual(tone, generateLessonPairs("zh-CN", "tone-4-neutral"));
  } finally {
    f.done();
  }
});

test("the get-lesson-pairs handle rejects a contrast that does not match the language", () => {
  const f = activateWithHandlers();
  try {
    const handler = f.handlers.get("get-lesson-pairs")!;
    assert.throws(() => handler({ language: "en-US", contrast: "tone-2-3" }), /matches the language/);
    assert.throws(() => handler({ language: "fr-FR", contrast: "l-r" }), /en-US or zh-CN/);
    assert.throws(() => handler(null), /en-US or zh-CN/);
  } finally {
    f.done();
  }
});

test("disposing the plugin removes the get-lesson-pairs handle", () => {
  const f = activateWithHandlers();
  f.done();
  assert.ok(f.disposed.includes("get-lesson-pairs"));
});
