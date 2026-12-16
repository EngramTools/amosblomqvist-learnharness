import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import type { JsonValue, PluginFrontendContext, PluginQuestionGradingContext, PluginQuestionMountContext, PluginQuestionRenderer } from "learnharness-plugin-api";
import { activate as activateFrontend } from "../src/main.ts";
import type { PassageAnswer, PassagePayload, PassageResult } from "../src/passage-contract.ts";
import { installCapture, settle, type Capture } from "./support/fake-capture.ts";
import { sendJson, stubSpeechServer, type StubServer } from "./support/http-stub.ts";
import { speakingBackend } from "./support/speaking-backend.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(here, "fixtures", name), "utf8"));
const stubs: StubServer[] = [];
after(async () => { for (const stub of stubs) await stub.close(); });

const QUESTIONS = [0, 1, 2].map(index => ({ question: `Q${index}`, options: ["a", "b", "c", "d"], correctIndex: 0 }));

/** A scripted reading of one word, as Azure returns it with a reference text. */
const scripted = (word: string, phonemes: string[]) => ({
  RecognitionStatus: "Success",
  NBest: [{ AccuracyScore: 90, FluencyScore: 90, CompletenessScore: 100, Words: [{ Word: word, AccuracyScore: 90, ErrorType: "None", Phonemes: phonemes.map(Phoneme => ({ Phoneme, AccuracyScore: 90 })) }] }],
});

const unheard = { RecognitionStatus: "Success", DisplayText: "I like the zoo.", NBest: [{ AccuracyScore: 80, FluencyScore: 70, Words: [{ Word: "zoo", AccuracyScore: 80, ErrorType: "None" }] }] };

type Case = { language: "en-US" | "zh-CN"; words: string[]; sentence: unknown; wordReading: (word: string) => unknown };

/** Runs one flow: answer, grade, take the speaking step, say each word, say a sentence. */
async function runFlow(flow: Case) {
  // Every scripted word request's reference text, so a test can check which word each row graded.
  const references: string[] = [];
  const azure = await stubSpeechServer((request, response) => {
    const header = JSON.parse(Buffer.from(String(request.headers["pronunciation-assessment"]), "base64").toString());
    if (header.ReferenceText !== "") references.push(header.ReferenceText);
    sendJson(response, 200, header.ReferenceText === "" ? flow.sentence : flow.wordReading(header.ReferenceText));
  });
  stubs.push(azure);
  const backend = speakingBackend({ judge: { endpointBase: azure.host } });
  await backend.call("save-settings", { key: "azure-key", region: "westus" });
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  let renderer: PluginQuestionRenderer<PassagePayload, PassageAnswer> | undefined;
  const stop = activateFrontend({
    call: backend.call,
    ui: { mountMarkdown: () => ({ update() {}, dispose() {} }) },
    registerQuestionRenderer(value: PluginQuestionRenderer<PassagePayload, PassageAnswer>) {
      if (value.id === "graded-passage") renderer = value;
      return () => {};
    },
    registerProblemRenderer: () => () => {},
    registerSettings: () => () => {},
    registerAction: () => () => {},
    placeAction: () => () => {},
    registerView: () => () => {},
  } as unknown as PluginFrontendContext);
  const controller = new AbortController();
  const payload: PassagePayload = { language: flow.language, text: "Text.", plannedWords: flow.words, names: [], questions: QUESTIONS, mode: "read-first" };
  const context: PluginQuestionMountContext<PassagePayload> = { input: { question: "Read.", type: "check", nodeId: "n", payload }, chatId: "c", questionId: "q", contractVersion: 1, variant: "teach", signal: controller.signal };
  const answer: PassageAnswer = { choices: [0, 0, 0] };
  const graded = backend.passage.gradeAnswer!({ ...context, answer, signal: controller.signal } as PluginQuestionGradingContext<PassagePayload, PassageAnswer>) as PassageResult;
  const container = document.createElement("div");
  document.body.append(container);
  renderer!.mountAnswered!(container, { ...context, answer, grading: { result: graded as unknown as JsonValue } });
  return { container, graded, azure, references, finish: () => { controller.abort(); stop(); backend.cleanup(); } };
}

async function say(scope: Element, capture: Capture): Promise<void> {
  const record = scope.querySelector<HTMLButtonElement>(".lh-coach-read-aloud-editor__record")!;
  const stop = scope.querySelector<HTMLButtonElement>(".lh-coach-read-aloud-editor__stop")!;
  record.click();
  await settle();
  capture.speak(800);
  stop.click();
  await settle();
}

const cases: Array<[string, Case, string, RegExp]> = [
  ["en-US", { language: "en-US", words: ["friends", "park"], sentence: fixture("azure-unscripted-en-us.json"), wordReading: text => scripted(text, ["f"]) }, "Last weekend I went to the park with my friends.", /f 94 · ɹ 94 · ɛ 94 · n 94 · d 94 · z 94/],
  ["zh-CN", { language: "zh-CN", words: ["朋友", "公园"], sentence: fixture("azure-unscripted-zh-cn.json"), wordReading: text => scripted(text, ["peng 2", "you 3"]) }, "我周末和朋友一起去公园。", /hé 100 · péng 100 · yǒu 96/],
];

for (const [name, flow, recognised, units] of cases) {
  test(`${name}: the passage result offers the speaking step; each planned word is graded, then a sentence`, async () => {
    const capture = installCapture();
    const f = await runFlow(flow);
    try {
      assert.deepEqual(f.graded.status === "ok" ? f.graded.plannedWords : [], name === "en-US" ? ["friend", "park"] : flow.words);
      assert.equal(f.container.querySelector(".lh-coach-speaking"), null, "the step is offered, not shown");
      f.container.querySelector<HTMLButtonElement>(".lh-coach-speaking-offer__button")!.click();
      const rows = [...f.container.querySelectorAll(".lh-coach-speaking__word")];
      assert.equal(rows.length, 2);
      for (const row of rows) {
        await say(row, capture);
        assert.equal(row.querySelectorAll(".lh-coach-read-aloud__word").length > 0, true, `a graded row for ${(row as HTMLElement).dataset.word}`);
      }
      assert.deepEqual(f.references, f.graded.status === "ok" ? f.graded.plannedWords : [], "each row graded its own planned word");
      const section = f.container.querySelector(".lh-coach-speaking__sentence")!;
      await say(section, capture);
      assert.match(section.textContent ?? "", /Used the word/);
      assert.ok((section.textContent ?? "").includes(recognised));
      assert.match(section.textContent ?? "", /Accuracy \d+ · Fluency \d+/);
      assert.equal(section.querySelector(".lh-coach-speaking__units")?.textContent?.startsWith(name === "en-US" ? "friends:" : "和朋友:"), true);
      assert.match(section.querySelector(".lh-coach-speaking__units")?.textContent ?? "", units);
    } finally {
      capture.restore();
      f.finish();
    }
  });
}

test("a sentence without the chosen word says so", async () => {
  const capture = installCapture();
  const f = await runFlow({ language: "en-US", words: ["friends", "park"], sentence: unheard, wordReading: text => scripted(text, ["p"]) });
  try {
    f.container.querySelector<HTMLButtonElement>(".lh-coach-speaking-offer__button")!.click();
    const section = f.container.querySelector(".lh-coach-speaking__sentence")!;
    const picker = [...section.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    assert.deepEqual(picker.map(radio => radio.value), ["friend", "park"]);
    assert.equal(picker[0]!.checked, true, "the first word is chosen by default");
    await say(section, capture);
    assert.match(section.textContent ?? "", /I did not hear the word/);
    assert.equal(section.querySelector(".lh-coach-speaking__units"), null);
  } finally {
    capture.restore();
    f.finish();
  }
});

test("the speaking recording stops by itself at 30 seconds", async t => {
  const capture = installCapture();
  const f = await runFlow({ language: "en-US", words: ["friends"], sentence: unheard, wordReading: text => scripted(text, ["f"]) });
  try {
    f.container.querySelector<HTMLButtonElement>(".lh-coach-speaking-offer__button")!.click();
    const section = f.container.querySelector(".lh-coach-speaking__sentence")!;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    section.querySelector<HTMLButtonElement>(".lh-coach-read-aloud-editor__record")!.click();
    await settle();
    capture.speak(800);
    t.mock.timers.tick(29_999);
    assert.equal(section.querySelector<HTMLButtonElement>(".lh-coach-read-aloud-editor__stop")!.disabled, false, "still recording at 29.999 s");
    t.mock.timers.tick(1);
    await settle();
    assert.equal(f.azure.requests.length, 1, "the clip was sent once the limit stopped it");
  } finally {
    capture.restore();
    f.finish();
  }
});

test("picking another word makes it the sentence's target", async () => {
  const capture = installCapture();
  const f = await runFlow({ language: "en-US", words: ["friends", "park"], sentence: fixture("azure-unscripted-en-us.json"), wordReading: text => scripted(text, ["p"]) });
  try {
    f.container.querySelector<HTMLButtonElement>(".lh-coach-speaking-offer__button")!.click();
    const section = f.container.querySelector(".lh-coach-speaking__sentence")!;
    const park = [...section.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(radio => radio.value === "park")!;
    park.checked = true;
    park.dispatchEvent(new section.ownerDocument.defaultView!.Event("change"));
    await say(section, capture);
    assert.match(section.textContent ?? "", /Used the word/);
    assert.equal(section.querySelector(".lh-coach-speaking__units")?.textContent?.startsWith("park:"), true, "the park word's scores, not friends'");
  } finally {
    capture.restore();
    f.finish();
  }
});
