import assert from "node:assert/strict";
import { test } from "node:test";
import { LearnerStore } from "../src/learner-store.ts";
import { type FrontendFixture, withFixture } from "./support/read-or-listen-fixture.ts";

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

const picker = (container: HTMLElement) => container.querySelector(".lh-coach-read-or-listen__level-picker");
const startButton = (container: HTMLElement) => picker(container)!.querySelector("button")!;
const choices = (container: HTMLElement) => [...picker(container)!.querySelectorAll("option")].map(option => option.textContent);

async function openView(fixture: FrontendFixture): Promise<HTMLElement> {
  const container = fixture.mountView();
  await settle();
  return container;
}

const selected = (container: HTMLElement) => [...picker(container)!.querySelectorAll("option")].find(option => option.selected);

function choose(container: HTMLElement, value: string): void {
  picker(container)!.querySelector<HTMLOptionElement>(`option[value="${value}"]`)!.selected = true;
  const select = picker(container)!.querySelector("select")!;
  select.dispatchEvent(new (select.ownerDocument.defaultView!.Event)("change"));
}

test("without a working level the view offers the English bands and starts no agent", () => withFixture(async fixture => {
  const container = await openView(fixture);
  assert.deepEqual(choices(container), ["Choose your level", "A1", "A2", "B1", "B2"]);
  assert.ok(container.textContent?.includes("change it later in Language coach settings"), container.textContent ?? "");
  assert.equal(fixture.backend.agents.creates.length, 0);
  assert.equal(fixture.backend.catalogCalls, 0);
}));

test("Start saves nothing before the learner chooses a level", () => withFixture(async fixture => {
  const container = await openView(fixture);
  assert.equal(selected(container)?.textContent, "Choose your level");
  assert.equal(startButton(container).disabled, true);

  startButton(container).click();
  await settle();
  assert.ok(!fixture.calls.includes("save-learner-profile"));
  assert.equal(fixture.backend.agents.sends.length, 0);
}));

test("Start saves the chosen level, keeps the interests and word bank, and starts one passage on a double click", () => withFixture(async fixture => {
  const directory = fixture.backend.dataDirectory;
  await fixture.backend.call("save-learner-profile", { locale: "en-US", interests: ["travel"] });
  LearnerStore.load(directory).addLearning("en-US", "ferry");
  const container = await openView(fixture);

  choose(container, "3");
  const start = startButton(container);
  start.click();
  start.click();
  await settle();

  const store = LearnerStore.load(directory);
  assert.equal(store.read("en-US").workingLevel, 3);
  assert.deepEqual(store.read("en-US").interests, ["travel"]);
  assert.deepEqual(store.learningWords("en-US"), new Set(["ferry"]));
  assert.equal(fixture.calls.filter(name => name === "save-learner-profile").length, 1);
  assert.equal(fixture.backend.agents.sends.length, 1);
  assert.ok(fixture.backend.agents.sends[0]!.text.includes("B1"), fixture.backend.agents.sends[0]!.text);
  assert.equal(picker(container), null);
  assert.ok(container.textContent?.includes("Writing a passage…"));
}));

test("a failed save shows its message and Start works again", () => withFixture(async fixture => {
  const save = fixture.backend.handlers.get("save-learner-profile")!;
  fixture.backend.handlers.set("save-learner-profile", () => { throw new Error("The learner record could not be saved."); });
  const container = await openView(fixture);

  choose(container, "2");
  startButton(container).click();
  await settle();
  assert.equal(picker(container)?.querySelector('[role="alert"]')?.textContent, "The learner record could not be saved.");
  assert.equal(startButton(container).disabled, false);
  assert.equal(selected(container)?.textContent, "A2");
  assert.equal(fixture.backend.agents.sends.length, 0);

  fixture.backend.handlers.set("save-learner-profile", save);
  startButton(container).click();
  await settle();
  assert.equal(fixture.backend.agents.sends.length, 1);
}));

test("a Mandarin learner is offered the HSK bands", () => withFixture(async fixture => {
  await fixture.backend.call("save-settings", { targetLanguage: "zh-CN" });
  const container = await openView(fixture);
  assert.deepEqual(choices(container), ["Choose your level", "HSK 1", "HSK 2", "HSK 3", "HSK 4", "HSK 5", "HSK 6"]);
}));

test("a learner with a working level never sees the picker", () => withFixture(async fixture => {
  await fixture.backend.call("save-learner-profile", { locale: "en-US", workingLevel: 2 });
  const container = await openView(fixture);
  assert.equal(picker(container), null);
  assert.equal(fixture.backend.agents.sends.length, 1);
}));
