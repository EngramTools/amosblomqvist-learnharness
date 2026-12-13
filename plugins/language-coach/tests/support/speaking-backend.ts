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

/** Small Mandarin word data in the HSK build's shape: the fixture sentences' words, 我们 (so 我 is not found inside it),
 *  and list words the real segmenter splits (不|客气, 中|国). */
const ZH_VOCAB = [
  ["我", "wǒ", 1], ["我们", "wǒ men", 1], ["和", "hé", 1], ["去", "qù", 1], ["朋友", "péng you", 1], ["一起", "yì qǐ", 1],
  ["公园", "gōng yuán", 2], ["周末", "zhōu mò", 3], ["不客气", "bú kè qi", 1], ["中国", "zhōng guó", 1], ["觉得", "jué de", 1],
  ["很", "hěn", 1], ["好", "hǎo", 1],
];

export type SpeakingBackend = {
  call: (name: string, input?: unknown) => Promise<unknown>;
  dataDirectory: string;
  passage: PluginQuestionTypeDefinition;
  cleanup: () => void;
};

/** The real backend over the English and Mandarin word data; `options` points its judges at stubs, and `zhVocab`
 *  replaces the Mandarin list file's content. */
export function speakingBackend(options: LanguageCoachBackendOptions = {}, zhVocab = JSON.stringify(ZH_VOCAB)): SpeakingBackend {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "passage-speaking-"));
  const directory = path.join(root, "plugin");
  fs.mkdirSync(path.join(directory, "vocab"), { recursive: true });
  fs.writeFileSync(path.join(directory, "vocab", "en-US.json"), JSON.stringify(EN_VOCAB));
  fs.writeFileSync(path.join(directory, "vocab", "zh-CN.json"), zhVocab);
  fs.writeFileSync(path.join(directory, "vocab", "zh-CN-glosses.json"), "{}");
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
