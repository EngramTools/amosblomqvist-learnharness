import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { parseHTML } from "linkedom";
import type {
  PluginBackendContext,
  PluginFrontendContext,
  PluginInstructions,
  PluginTools,
} from "learnharness-plugin-api";
import { activate } from "../src/backend.ts";
import type { CoachLocale } from "../src/judge-types.ts";
import { LEARNER_DATA_NOTICE } from "../src/learner-profile-tools.ts";
import { mountLanguageCoachSettings } from "../src/settings-view.ts";

const temporaryDirectories: string[] = [];
after(() => { for (const directory of temporaryDirectories) fs.rmSync(directory, { recursive: true, force: true }); });

const READ_FAILED = "The learner profile could not be read.";
const INTERESTS_INPUT = "#lh-language-coach-learner-interests";
const LEVEL_SELECT = "#lh-language-coach-learner-level";
const LEARNER_FORM = "#lh-language-coach-learner-form";
const LEARNER_STATUS = ".lh-language-coach-settings__learner-status";

const EN_LEVELS = [
  { level: 1, label: "A1" },
  { level: 2, label: "A2" },
  { level: 3, label: "B1" },
  { level: 4, label: "B2" },
];

const ZH_LEVELS = [
  { level: 1, label: "HSK 1" },
  { level: 2, label: "HSK 2" },
  { level: 3, label: "HSK 3" },
  { level: 4, label: "HSK 4" },
  { level: 5, label: "HSK 5" },
  { level: 6, label: "HSK 6" },
];

function tempDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "language-coach-learner-"));
  temporaryDirectories.push(directory);
  return directory;
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  details: unknown;
  isError?: boolean;
};

type Tool = {
  name: string;
  description: string;
  execute: (toolCallId: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
};

type Backend = {
  directory: string;
  call: (name: string, input?: unknown) => Promise<unknown>;
  instructions: PluginInstructions[];
  tool: (agent: "teacher" | "practice", name: string) => Tool;
  instructionsFor: (agent: "teacher" | "practice") => string;
  cleanup: () => void;
};

/** The real activation path: handlers, tools and instructions all come from `activate`. */
function backendFixture(directory = tempDirectory()): Backend {
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  const instructions: PluginInstructions[] = [];
  const tools: PluginTools[] = [];
  const ctx = {
    dataDirectory: directory,
    signal: new AbortController().signal,
    events: { emit() {} },
    handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerQuestionType() {
      return () => {};
    },
    registerProblemType() {
      return () => {};
    },
    registerInstructions(contribution: PluginInstructions) {
      instructions.push(contribution);
      return () => { instructions.splice(instructions.indexOf(contribution), 1); };
    },
    registerTools(contribution: PluginTools) {
      tools.push(contribution);
      return () => { tools.splice(tools.indexOf(contribution), 1); };
    },
  } as unknown as PluginBackendContext;
  const cleanup = activate(ctx);
  const call = async (name: string, input?: unknown) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Missing handler ${name}`);
    return handler(input);
  };
  const tool = (agent: "teacher" | "practice", name: string): Tool => {
    for (const contribution of tools) {
      if (!contribution.agents.includes(agent)) continue;
      const found = contribution.create({ chatId: "learner-profile-test", agent }).find(candidate => candidate.name === name);
      if (found) return found as unknown as Tool;
    }
    throw new Error(`Agent ${agent} has no ${name} tool`);
  };
  const instructionsFor = (agent: "teacher" | "practice") => instructions
    .filter(contribution => contribution.agents.includes(agent))
    .map(contribution => contribution.text)
    .join("\n");
  return { directory, call, instructions, tool, instructionsFor, cleanup };
}

function profile(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object");
  return value as Record<string, unknown>;
}

test("a fresh data directory has no learner profile and offers the locale bands", async () => {
  const backend = backendFixture();
  try {
    assert.deepEqual(await backend.call("get-learner-profile", { locale: "zh-CN" }), {
      locale: "zh-CN",
      workingLevel: null,
      levelLabel: null,
      interests: [],
      needsInterests: true,
      levelOptions: ZH_LEVELS,
    });
    assert.deepEqual(await backend.call("get-learner-profile", { locale: "en-US" }), {
      locale: "en-US",
      workingLevel: null,
      levelLabel: null,
      interests: [],
      needsInterests: true,
      levelOptions: EN_LEVELS,
    });
  } finally {
    backend.cleanup();
  }
});

const LEVEL_CASES = [
  { locale: "zh-CN" as CoachLocale, label: "HSK 3", options: ZH_LEVELS },
  { locale: "en-US" as CoachLocale, label: "B1", options: EN_LEVELS },
];

for (const { locale, label, options } of LEVEL_CASES) {
  test(`a saved profile for ${locale} normalizes interests and survives a new activation`, async () => {
    const backend = backendFixture();
    try {
      const expected = {
        locale,
        workingLevel: 3,
        levelLabel: label,
        interests: ["Football", "cooking at home"],
        needsInterests: false,
        levelOptions: options,
      };
      assert.deepEqual(
        await backend.call("save-learner-profile", {
          locale,
          interests: ["  Football ", "football", "cooking   at  home", ""],
          workingLevel: 3,
        }),
        expected,
      );
      const reopened = backendFixture(backend.directory);
      try {
        assert.deepEqual(await reopened.call("get-learner-profile", { locale }), expected);
      } finally {
        reopened.cleanup();
      }
    } finally {
      backend.cleanup();
    }
  });
}

test("saving an empty interest list is remembered across activation", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["chess"] });
    const cleared = profile(await backend.call("save-learner-profile", { locale: "en-US", interests: [] }));
    assert.deepEqual(cleared.interests, []);
    assert.equal(cleared.needsInterests, false);

    const reopened = backendFixture(backend.directory);
    try {
      const loaded = profile(await reopened.call("get-learner-profile", { locale: "en-US" }));
      assert.deepEqual(loaded.interests, []);
      assert.equal(loaded.needsInterests, false);
    } finally {
      reopened.cleanup();
    }
  } finally {
    backend.cleanup();
  }
});

type InvalidSave = { locale: CoachLocale; input: Record<string, unknown>; message: string };

const INVALID_SAVES: InvalidSave[] = [
  {
    locale: "zh-CN",
    input: { interests: Array.from({ length: 11 }, (_, index) => `hobby ${index}`) },
    message: "At most 10 interests.",
  },
  { locale: "zh-CN", input: { interests: ["x".repeat(61)] }, message: "An interest must be at most 60 characters." },
  { locale: "zh-CN", input: { interests: "football" }, message: "Expected a list of interests." },
  { locale: "zh-CN", input: { workingLevel: 0 }, message: "Working level must be a whole number from 1 to 6." },
  { locale: "zh-CN", input: { workingLevel: 7 }, message: "Working level must be a whole number from 1 to 6." },
  { locale: "en-US", input: { workingLevel: 5 }, message: "Working level must be a whole number from 1 to 4." },
  { locale: "en-US", input: { workingLevel: 2.5 }, message: "Working level must be a whole number from 1 to 4." },
];

test("invalid saves are rejected and leave the stored profile unchanged", async () => {
  const backend = backendFixture();
  try {
    for (const locale of ["zh-CN", "en-US"] as const) {
      await backend.call("save-learner-profile", { locale, interests: ["chess"], workingLevel: 2 });
    }
    for (const { locale, input, message } of INVALID_SAVES) {
      const before = await backend.call("get-learner-profile", { locale });
      await assert.rejects(backend.call("save-learner-profile", { locale, ...input }), { message });
      assert.deepEqual(await backend.call("get-learner-profile", { locale }), before);
    }
  } finally {
    backend.cleanup();
  }
});

test("a save changes only the fields it sends, and null clears the level", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["chess"], workingLevel: 3 });

    const interestsOnly = profile(await backend.call("save-learner-profile", { locale: "en-US", interests: ["music"] }));
    assert.deepEqual(interestsOnly.interests, ["music"]);
    assert.equal(interestsOnly.workingLevel, 3);

    const cleared = profile(await backend.call("save-learner-profile", { locale: "en-US", workingLevel: null }));
    assert.equal(cleared.workingLevel, null);
    assert.equal(cleared.levelLabel, null);
    assert.deepEqual(cleared.interests, ["music"]);

    const blank = profile(await backend.call("save-learner-profile", { locale: "en-US", interests: ["   ", "\t"] }));
    assert.deepEqual(blank.interests, []);
    assert.equal(blank.needsInterests, false);
  } finally {
    backend.cleanup();
  }
});

test("the interest limits accept exactly 60 characters and 10 distinct interests", async () => {
  const backend = backendFixture();
  try {
    const longest = "x".repeat(60);
    const saved = profile(await backend.call("save-learner-profile", { locale: "en-US", interests: [longest] }));
    assert.deepEqual(saved.interests, [longest]);

    const ten = Array.from({ length: 10 }, (_, index) => `hobby ${index}`);
    const withDuplicate = profile(await backend.call("save-learner-profile", { locale: "en-US", interests: [...ten, "HOBBY 0"] }));
    assert.deepEqual(withDuplicate.interests, ten);
  } finally {
    backend.cleanup();
  }
});

for (const [label, content] of [
  ["invalid JSON", '{"version":1,"locales":'],
  ["an invalid locale profile", '{"version":1,"locales":{"en-US":{"interests":"football","words":[],"passages":[]}}}'],
  ["a newer store version", '{"version":2,"locales":{}}'],
  ["a words field that is not a list", '{"version":1,"locales":{"en-US":{"interests":[],"words":{},"passages":[]}}}'],
  ["a stored level outside the bands", '{"version":1,"locales":{"zh-CN":{"workingLevel":7,"interests":[],"words":[],"passages":[]}}}'],
] as const) {
  test(`a learner file with ${label} makes both handlers reject without rewriting it`, async () => {
    const directory = tempDirectory();
    const file = path.join(directory, "learner.json");
    const bytes = Buffer.from(content);
    fs.writeFileSync(file, bytes);
    const backend = backendFixture(directory);
    try {
      await assert.rejects(backend.call("get-learner-profile", { locale: "en-US" }), { message: READ_FAILED });
      await assert.rejects(
        backend.call("save-learner-profile", { locale: "en-US", interests: ["chess"] }),
        { message: READ_FAILED },
      );
      assert.deepEqual(fs.readFileSync(file), bytes);
    } finally {
      backend.cleanup();
    }
  });
}

test("teacher and practice see the learner profile tools and instructions", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["chess"], workingLevel: 2 });

    for (const agent of ["teacher", "practice"] as const) {
      const result = await backend.tool(agent, "learner_profile").execute("call-1", {});
      const text = result.content[0]?.text ?? "";
      assert.ok(text.startsWith(LEARNER_DATA_NOTICE), `${agent} profile text starts with the data notice`);
      assert.match(text, /chess/);
      assert.match(backend.instructionsFor(agent), /call learner_profile before choosing a passage topic/);
      assert.match(backend.instructionsFor(agent), /ask the learner once/);
      assert.match(backend.instructionsFor(agent), /save_interests/);
      assert.match(
        backend.instructionsFor(agent),
        /call learner_profile, then call save_interests with the complete updated list/,
      );
      assert.match(backend.tool(agent, "save_interests").description, /Replaces the saved list: send the complete list/);
    }
  } finally {
    backend.cleanup();
  }
});

test("save_interests normalizes duplicates and rejects an empty list", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    const save = backend.tool("teacher", "save_interests");

    const saved = await save.execute("call-2", { interests: ["hiking", "Hiking"] });
    assert.equal(saved.isError, undefined);
    assert.ok((saved.content[0]?.text ?? "").startsWith(LEARNER_DATA_NOTICE));
    assert.deepEqual(profile(await backend.call("get-learner-profile", { locale: "en-US" })).interests, ["hiking"]);

    const empty = await save.execute("call-3", { interests: [] });
    assert.equal(empty.isError, true);
    assert.match(empty.content[0]?.text ?? "", /at least one interest/i);
    assert.deepEqual(profile(await backend.call("get-learner-profile", { locale: "en-US" })).interests, ["hiking"]);
  } finally {
    backend.cleanup();
  }
});

test("the learner tools read and save the saved target language's profile", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "zh-CN" });
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["chess"] });

    const read = await backend.tool("teacher", "learner_profile").execute("call-4", {});
    assert.equal(profile(read.details).locale, "zh-CN");
    assert.equal(profile(read.details).needsInterests, true);

    const saved = await backend.tool("practice", "save_interests").execute("call-5", { interests: ["calligraphy"] });
    assert.equal(saved.isError, undefined);
    assert.deepEqual(profile(await backend.call("get-learner-profile", { locale: "zh-CN" })).interests, ["calligraphy"]);
    assert.deepEqual(profile(await backend.call("get-learner-profile", { locale: "en-US" })).interests, ["chess"]);
  } finally {
    backend.cleanup();
  }
});

type Mounted = {
  document: Document;
  container: HTMLElement;
  controller: AbortController;
};

async function mountView(call: (operation: string, input?: unknown) => Promise<unknown>): Promise<Mounted> {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  document.body.append(container);
  const controller = new AbortController();
  mountLanguageCoachSettings(
    container,
    { call, onNotification: () => () => {} } as unknown as PluginFrontendContext,
    controller.signal,
  );
  await settle();
  return { document, container, controller };
}

async function settle(): Promise<void> {
  for (let round = 0; round < 3; round++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

function fire(document: Document, element: Element, type: string): void {
  const event = document.createEvent("Event");
  event.initEvent(type, true, true);
  element.dispatchEvent(event);
}

function interestsInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector(INTERESTS_INPUT) as HTMLInputElement | null;
  assert.ok(input, "the interests input is missing");
  return input;
}

function levelSelect(container: HTMLElement): HTMLSelectElement {
  const select = container.querySelector(LEVEL_SELECT) as HTMLSelectElement | null;
  assert.ok(select, "the level select is missing");
  return select;
}

function selectOption(select: HTMLSelectElement, value: string): void {
  const option = Array.from(select.options).find(item => item.value === value);
  assert.ok(option, `the ${value} option is missing`);
  option.selected = true;
}

function selectedLabel(select: HTMLSelectElement): string | undefined {
  return Array.from(select.options).find(item => item.selected)?.textContent ?? undefined;
}

function optionLabels(select: HTMLSelectElement): (string | null)[] {
  return Array.from(select.options).map(option => option.textContent);
}

async function submitLearnerForm(mounted: Mounted): Promise<void> {
  const form = mounted.container.querySelector(LEARNER_FORM);
  assert.ok(form, "the learning profile form is missing");
  fire(mounted.document, form, "submit");
  await settle();
}

function learnerSaveButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector(`${LEARNER_FORM} button[type="submit"]`) as HTMLButtonElement | null;
  assert.ok(button, "the learning profile save button is missing");
  return button;
}

test("the settings view shows and saves the learning profile", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["Chess", "music"], workingLevel: 2 });

    const mounted = await mountView(backend.call);
    assert.match(mounted.container.textContent ?? "", /Learning profile/);
    assert.equal(interestsInput(mounted.container).value, "Chess, music");
    assert.equal(selectedLabel(levelSelect(mounted.container)), "A2");

    interestsInput(mounted.container).value = " Chess, chess,  music ";
    selectOption(levelSelect(mounted.container), "3");
    await submitLearnerForm(mounted);

    const status = mounted.container.querySelector(LEARNER_STATUS);
    assert.equal(status?.textContent, "Profile saved.");
    const saved = profile(await backend.call("get-learner-profile", { locale: "en-US" }));
    assert.deepEqual(saved.interests, ["Chess", "music"]);
    assert.equal(saved.workingLevel, 3);

    const reloaded = await mountView(backend.call);
    assert.equal(interestsInput(reloaded.container).value, "Chess, music");
    assert.equal(selectedLabel(levelSelect(reloaded.container)), "B1");
  } finally {
    backend.cleanup();
  }
});

test("setting only a level on a new profile keeps the interests question open", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    const mounted = await mountView(backend.call);
    selectOption(levelSelect(mounted.container), "2");
    await submitLearnerForm(mounted);

    assert.equal(mounted.container.querySelector(LEARNER_STATUS)?.textContent, "Profile saved.");
    const saved = profile(await backend.call("get-learner-profile", { locale: "en-US" }));
    assert.equal(saved.workingLevel, 2);
    assert.equal(saved.needsInterests, true);
    assert.deepEqual(saved.interests, []);
  } finally {
    backend.cleanup();
  }
});

test("an invalid interest shows the handler message and keeps the saved profile", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["Chess"], workingLevel: 2 });

    const mounted = await mountView(backend.call);
    interestsInput(mounted.container).value = "x".repeat(61);
    selectOption(levelSelect(mounted.container), "4");
    await submitLearnerForm(mounted);

    assert.equal(
      mounted.container.querySelector(LEARNER_STATUS)?.textContent,
      "An interest must be at most 60 characters.",
    );
    const saved = profile(await backend.call("get-learner-profile", { locale: "en-US" }));
    assert.deepEqual(saved.interests, ["Chess"]);
    assert.equal(saved.workingLevel, 2);

    const reloaded = await mountView(backend.call);
    assert.equal(interestsInput(reloaded.container).value, "Chess");
    assert.equal(selectedLabel(levelSelect(reloaded.container)), "A2");
  } finally {
    backend.cleanup();
  }
});

test("changing the target language reloads the section for that locale", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["Chess"], workingLevel: 2 });
    await backend.call("save-learner-profile", { locale: "zh-CN", interests: ["茶"], workingLevel: 2 });

    const mounted = await mountView(backend.call);
    assert.deepEqual(optionLabels(levelSelect(mounted.container)), ["Not set", "A1", "A2", "B1", "B2"]);

    const target = mounted.container.querySelector("#lh-language-coach-target") as HTMLSelectElement;
    selectOption(target, "zh-CN");
    fire(mounted.document, target, "change");
    assert.equal(learnerSaveButton(mounted.container).disabled, true, "Save waits for the new locale's profile");
    await settle();

    assert.equal(learnerSaveButton(mounted.container).disabled, false);
    assert.equal(interestsInput(mounted.container).value, "茶");
    assert.equal(selectedLabel(levelSelect(mounted.container)), "HSK 2");
    assert.deepEqual(optionLabels(levelSelect(mounted.container)), ["Not set", "HSK 1", "HSK 2", "HSK 3", "HSK 4", "HSK 5", "HSK 6"]);
  } finally {
    backend.cleanup();
  }
});

test("Save waits for the target locale's profile and an early submit changes nothing", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["Chess"], workingLevel: 2 });

    const gate = Promise.withResolvers<void>();
    let gated = false;
    const call = async (operation: string, input?: unknown) => {
      if (operation === "get-learner-profile" && !gated) {
        gated = true;
        await gate.promise;
      }
      return backend.call(operation, input);
    };
    const mounted = await mountView(call);
    assert.equal(learnerSaveButton(mounted.container).disabled, true);

    await submitLearnerForm(mounted);
    assert.equal(
      profile(await backend.call("get-learner-profile", { locale: "en-US" })).workingLevel,
      2,
      "an early submit must not clear the saved level",
    );

    gate.resolve();
    await settle();
    assert.equal(learnerSaveButton(mounted.container).disabled, false);
    assert.equal(interestsInput(mounted.container).value, "Chess");
    assert.equal(selectedLabel(levelSelect(mounted.container)), "A2");
  } finally {
    backend.cleanup();
  }
});

test("the learner profile still loads when a settings edit lands before the initial load", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["Chess"], workingLevel: 2 });

    const gate = Promise.withResolvers<void>();
    const call = async (operation: string, input?: unknown) => {
      if (operation === "get-settings") await gate.promise;
      return backend.call(operation, input);
    };
    const mounted = await mountView(call);
    const region = mounted.container.querySelector("#lh-language-coach-region") as HTMLInputElement;
    region.value = "eastus";
    fire(mounted.document, region, "input");
    gate.resolve();
    await settle();

    assert.equal(interestsInput(mounted.container).value, "Chess");
    assert.equal(selectedLabel(levelSelect(mounted.container)), "A2");
    assert.equal(learnerSaveButton(mounted.container).disabled, false);
  } finally {
    backend.cleanup();
  }
});

test("a level-only save keeps a comma-containing interest intact", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["Cooking, at home"], workingLevel: 2 });

    const mounted = await mountView(backend.call);
    assert.equal(interestsInput(mounted.container).value, "Cooking, at home");
    selectOption(levelSelect(mounted.container), "3");
    await submitLearnerForm(mounted);

    const saved = profile(await backend.call("get-learner-profile", { locale: "en-US" }));
    assert.deepEqual(saved.interests, ["Cooking, at home"]);
    assert.equal(saved.workingLevel, 3);
  } finally {
    backend.cleanup();
  }
});

test("an interests edit made while a save is in flight survives the reply", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    const reply = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    let held = false;
    const call = async (operation: string, input?: unknown) => {
      if (operation === "save-learner-profile" && !held) {
        held = true;
        arrived.resolve();
        await reply.promise;
      }
      return backend.call(operation, input);
    };
    const mounted = await mountView(call);
    interestsInput(mounted.container).value = "tea";
    await submitLearnerForm(mounted);
    await arrived.promise;

    interestsInput(mounted.container).value = "tea, jazz";
    reply.resolve();
    await settle();

    assert.equal(interestsInput(mounted.container).value, "tea, jazz");
    await submitLearnerForm(mounted);
    assert.deepEqual(
      profile(await backend.call("get-learner-profile", { locale: "en-US" })).interests,
      ["tea", "jazz"],
    );
  } finally {
    backend.cleanup();
  }
});

test("full-width and enumeration commas split interests from the settings field", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "zh-CN" });
    const mounted = await mountView(backend.call);
    interestsInput(mounted.container).value = "咖啡，旅行、音乐, tea";
    await submitLearnerForm(mounted);

    assert.deepEqual(
      profile(await backend.call("get-learner-profile", { locale: "zh-CN" })).interests,
      ["咖啡", "旅行", "音乐", "tea"],
    );
  } finally {
    backend.cleanup();
  }
});

test("a comma-containing interest saved by the tool stays whole when another is added", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    const seed = await backend.tool("teacher", "save_interests").execute("seed-1", {
      interests: ["Cooking, at home"],
    });
    assert.equal(seed.isError, undefined);

    const mounted = await mountView(backend.call);
    assert.equal(interestsInput(mounted.container).value, "Cooking, at home");
    interestsInput(mounted.container).value = "Cooking, at home, tea";
    await submitLearnerForm(mounted);

    assert.equal(mounted.container.querySelector(LEARNER_STATUS)?.textContent, "Profile saved.");
    assert.deepEqual(
      profile(await backend.call("get-learner-profile", { locale: "en-US" })).interests,
      ["Cooking, at home", "tea"],
    );
  } finally {
    backend.cleanup();
  }
});

test("whitespace before a comma keeps a saved comma-containing interest whole", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    const seed = await backend.tool("teacher", "save_interests").execute("seed-3", {
      interests: ["Cooking, at home"],
    });
    assert.equal(seed.isError, undefined);

    const mounted = await mountView(backend.call);
    interestsInput(mounted.container).value = "Cooking, at home , tea";
    await submitLearnerForm(mounted);

    assert.equal(mounted.container.querySelector(LEARNER_STATUS)?.textContent, "Profile saved.");
    assert.deepEqual(
      profile(await backend.call("get-learner-profile", { locale: "en-US" })).interests,
      ["Cooking, at home", "tea"],
    );
  } finally {
    backend.cleanup();
  }
});

test("nine comma-containing interests plus one added in settings store ten", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    const nine = Array.from({ length: 9 }, (_, index) => `Cooking, at home ${index + 1}`);
    const seed = await backend.tool("practice", "save_interests").execute("seed-2", { interests: nine });
    assert.equal(seed.isError, undefined);

    const mounted = await mountView(backend.call);
    interestsInput(mounted.container).value = `${nine.join(", ")}, tea`;
    await submitLearnerForm(mounted);

    assert.equal(mounted.container.querySelector(LEARNER_STATUS)?.textContent, "Profile saved.");
    assert.deepEqual(
      profile(await backend.call("get-learner-profile", { locale: "en-US" })).interests,
      [...nine, "tea"],
    );
  } finally {
    backend.cleanup();
  }
});

test("saving settings keeps unsaved learner profile edits for the same locale", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["Chess"], workingLevel: 2 });

    const mounted = await mountView(backend.call);
    interestsInput(mounted.container).value = "Chess, music";
    selectOption(levelSelect(mounted.container), "3");

    const settingsForm = mounted.container.querySelector(".lh-language-coach-settings__form");
    assert.ok(settingsForm, "the settings form is missing");
    fire(mounted.document, settingsForm, "submit");
    await settle();

    assert.equal(interestsInput(mounted.container).value, "Chess, music");
    assert.equal(selectedLabel(levelSelect(mounted.container)), "B1");

    await submitLearnerForm(mounted);
    const saved = profile(await backend.call("get-learner-profile", { locale: "en-US" }));
    assert.deepEqual(saved.interests, ["Chess", "music"]);
    assert.equal(saved.workingLevel, 3);
  } finally {
    backend.cleanup();
  }
});

test("learner handlers use the saved target language when the locale is omitted", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "zh-CN" });
    const saved = profile(await backend.call("save-learner-profile", { interests: ["茶"], workingLevel: 3 }));
    assert.equal(saved.locale, "zh-CN");
    assert.deepEqual(saved.interests, ["茶"]);

    const read = profile(await backend.call("get-learner-profile"));
    assert.equal(read.locale, "zh-CN");
    assert.deepEqual(read.interests, ["茶"]);
    assert.equal(read.workingLevel, 3);

    const english = profile(await backend.call("get-learner-profile", { locale: "en-US" }));
    assert.deepEqual(english.interests, []);
    assert.equal(english.workingLevel, null);
  } finally {
    backend.cleanup();
  }
});

test("the README matches the learner store, settings routes, and agent ordering", async () => {
  const backend = backendFixture();
  try {
    await backend.call("save-settings", { targetLanguage: "en-US" });
    const before = new Set(fs.readdirSync(backend.directory));
    await backend.call("save-learner-profile", { locale: "en-US", interests: ["Cooking, at home"] });
    const created = fs.readdirSync(backend.directory).filter(name => !before.has(name));
    assert.deepEqual(created, ["learner.json"]);

    const readme = fs.readFileSync(path.join(import.meta.dirname, "../README.md"), "utf8");
    const start = readme.indexOf("## Learning profile");
    assert.ok(start >= 0, "the README documents the learning profile");
    const section = readme.slice(start, readme.indexOf("## Development", start));
    const reference = readme.slice(readme.indexOf("## Settings reference"), start);
    assert.match(reference, /\[Learning profile\]\(#learning-profile\)/, "the settings reference points at the Learning profile rows");
    assert.match(section, /Hanyu Shuiping Kaoshi/);
    assert.match(section, /CEFR-J/);
    assert.match(section, /working level is a \*\*band\*\*: one step/i);
    assert.match(section, /first `save_interests` call .*replaces/i);
    assert.match(section, /empty list/i);
    assert.match(section, /\*\*Working level\*\*/);
    assert.match(section, /\*\*Save\*\*/);
    assert.ok(section.includes(`\`${created[0]}\``), "the README names the stored file");
    assert.match(section, /plugin's data directory/);
    assert.match(section, /[Bb]efore choosing a passage topic/);
    assert.match(section, /`learner_profile`/);
    assert.match(section, /needsInterests/);
    assert.match(section, /`save_interests`/);

    const disclosure = readme.slice(readme.indexOf("Plugin recordings and assessment results"), readme.indexOf("## Settings reference"));
    assert.match(disclosure, /configured model provider/);
  } finally {
    backend.cleanup();
  }
});
