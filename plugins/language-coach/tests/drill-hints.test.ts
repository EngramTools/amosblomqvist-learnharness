import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { parseHTML } from "linkedom";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { activate } from "../src/backend.ts";
import { mountDrillHint } from "../src/drill-hint-view.ts";
import { mountReadAloudQuestion } from "../src/read-aloud-question-view.ts";
import { buildFixtureDist, tempFolder } from "./support/vocab-fixture.ts";

const temporary: string[] = [];
after(() => { for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true }); });


/** The built fixture vocabulary plus entries whose glosses carry dictionary notes. */
async function hintHandler() {
  const dist = await buildFixtureDist(temporary);
  const vocabFile = (name: string) => path.join(dist, "vocab", name);
  const rows = JSON.parse(fs.readFileSync(vocabFile("zh-CN.json"), "utf8"));
  rows.push(["马", "mǎ", 1], ["茶", "chá", 1], ["王", "wáng", 1]);
  fs.writeFileSync(vocabFile("zh-CN.json"), JSON.stringify(rows));
  const glosses = JSON.parse(fs.readFileSync(vocabFile("zh-CN-glosses.json"), "utf8"));
  glosses["马"] = ["surname Ma", "CL:匹[pi3]", "old variant of 馬[ma3]", "horse"];
  glosses["茶"] = ["tea (from 茶樹|茶树[cha2 shu4]) (Taiwan pr. [cha2])", "CL:杯[bei1]"];
  glosses["王"] = ["surname Wang", "CL:個|个[ge4]"];
  fs.writeFileSync(vocabFile("zh-CN-glosses.json"), JSON.stringify(glosses));
  const handlers = new Map<string, (input: unknown) => unknown>();
  activate({
    directory: dist, dataDirectory: tempFolder("hint-data-", temporary), signal: new AbortController().signal, events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown) { handlers.set(name, handler); return () => {}; },
    registerQuestionType: () => () => {}, registerProblemType: () => () => {}, registerInstructions: () => () => {}, registerTools: () => () => {},
  } as unknown as PluginBackendContext);
  return async (input: unknown) => handlers.get("get-drill-hints")!(input);
}

test("get-drill-hints gives each Mandarin word its pinyin and first useful sense", async () => {
  const hints = await hintHandler();
  assert.deepEqual(await hints({ text: "马，茶。王", locale: "zh-CN" }), {
    words: [
      { text: "马", pinyin: "mǎ", meaning: "horse" },
      { text: "茶", pinyin: "chá", meaning: "tea (from 茶樹|茶树)" },
      { text: "王", pinyin: "wáng" },
    ],
  });
  assert.deepEqual(await hints({ text: "horse", locale: "en-US" }), { words: [] });
  await assert.rejects(hints({ text: "  ", locale: "zh-CN" }), /must not be blank/);
  await assert.rejects(hints({ text: "马".repeat(501), locale: "zh-CN" }), /at most 500/);
});

function page() {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  document.body.append(container);
  return container;
}

const lineOf = (container: HTMLElement, part: "pinyin" | "meaning") =>
  container.querySelector(`.lh-coach-drill-hint__${part}`)?.textContent;

async function mountedHint(reply: unknown) {
  const container = page();
  mountDrillHint(container, { call: async () => reply, text: "喝茶", locale: "zh-CN", signal: new AbortController().signal });
  await settle();
  return container;
}

test("one word shows its meaning alone; several are labelled by their characters", async () => {
  const single = await mountedHint({ words: [{ text: "马", pinyin: "mǎ", meaning: "horse" }] });
  assert.equal(lineOf(single, "pinyin"), "mǎ");
  assert.equal(lineOf(single, "meaning"), "horse");
  const several = await mountedHint({ words: [
    { text: "喝", pinyin: "hē", meaning: "to drink" },
    { text: "了", pinyin: "le" },
    { text: "茶", pinyin: "chá", meaning: "tea" },
  ] });
  assert.equal(lineOf(several, "pinyin"), "hē le chá");
  assert.equal(lineOf(several, "meaning"), "喝 to drink · 茶 tea");
  assert.equal((await mountedHint({ words: [] })).textContent, "");
});

test("a reply after abort or dispose is dropped", async () => {
  for (const end of ["abort", "dispose"] as const) {
    const container = page();
    const reply = Promise.withResolvers<unknown>();
    const controller = new AbortController();
    const dispose = mountDrillHint(container, { call: () => reply.promise, text: "马", locale: "zh-CN", signal: controller.signal });
    if (end === "abort") controller.abort();
    else dispose();
    reply.resolve({ words: [{ text: "马", pinyin: "mǎ" }] });
    await settle();
    assert.equal(container.textContent, "", end);
  }
});

test("a failing hint leaves the question card with its text and a working Play reference", async () => {
  const container = page();
  const calls: string[] = [];
  const dispose = mountReadAloudQuestion(
    container,
    { mountMarkdown: () => ({ update() {}, dispose() {} }) },
    { input: { question: "Read", type: "check", nodeId: "n", payload: { text: "马", language: "zh-CN" } }, signal: new AbortController().signal },
    async <T>(operation: string): Promise<T> => {
      calls.push(operation);
      if (operation === "get-drill-hints") throw new Error("no hints");
      if (operation === "get-settings") return { configured: true, region: "westus" } as T;
      return { status: "unavailable", reason: "Azure is down." } as T;
    },
  );
  await settle();
  assert.equal(container.querySelector(".lh-coach-drill-hint")?.textContent, "");
  (container.querySelector("button") as HTMLButtonElement).click();
  await settle();
  assert.ok(calls.includes("get-reference-audio"));
  assert.match(container.textContent ?? "", /Azure is down\./);
  dispose();
  assert.equal(container.childElementCount, 0);
});
