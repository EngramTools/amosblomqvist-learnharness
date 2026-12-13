import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginBackendContext, PluginQuestionTypeDefinition } from "learnharness-plugin-api";
import { activate, type LanguageCoachBackendOptions } from "../../src/backend.ts";
import { encodeWav16kMono } from "../../src/wav-encoder.ts";

/** Small English word data in the shape the vocabulary build writes: headwords go, friend, park with their forms. */
const EN_VOCAB = {
  entries: [["go", 1, "", []], ["friend", 1, "", []], ["park", 1, "", []], ["art", 2, "", []], ["party", 2, "", []]],
  aliases: [],
  inflections: [["went", { headword: "go", band: 1 }], ["friends", { headword: "friend", band: 1 }]],
};

export type SpeakingBackend = {
  call: (name: string, input?: unknown) => Promise<unknown>;
  dataDirectory: string;
  passage: PluginQuestionTypeDefinition;
  cleanup: () => void;
};

/** The real backend over the English word data; `options` points its judges at stubs. */
export function speakingBackend(options: LanguageCoachBackendOptions = {}): SpeakingBackend {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "passage-speaking-"));
  const directory = path.join(root, "plugin");
  fs.mkdirSync(path.join(directory, "vocab"), { recursive: true });
  fs.writeFileSync(path.join(directory, "vocab", "en-US.json"), JSON.stringify(EN_VOCAB));
  const dataDirectory = path.join(root, "data");
  fs.mkdirSync(dataDirectory);
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  let passage: PluginQuestionTypeDefinition | undefined;
  const cleanup = activate({
    directory,
    dataDirectory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType(value: PluginQuestionTypeDefinition) {
      if (value.id === "graded-passage") passage = value;
      return () => {};
    },
    registerProblemType: () => () => {},
    registerInstructions: () => () => {},
    registerTools: () => () => {},
  } as unknown as PluginBackendContext, options);
  return {
    dataDirectory,
    get passage() { return passage!; },
    call: async (name, input) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Missing handler ${name}`);
      return handler(input);
    },
    cleanup: () => { cleanup(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

/** A recording as the view sends it: base64 WAV of `seconds` of silence. */
export function recordingOf(seconds = 1): string {
  return Buffer.from(encodeWav16kMono(new Float32Array(seconds * 16_000), 16_000)).toString("base64");
}
