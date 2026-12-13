import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import type { PluginFrontendContext, PluginSettingsRegistration } from "learnharness-plugin-api";
import { activate } from "../src/main.ts";
import { DEFAULT_EN_VOICE, DEFAULT_ZH_VOICE } from "../src/voice-config.ts";

type SavedState = {
  /** Whether an Azure key is saved. */
  configured: boolean;
  tonePerfectConfigured: boolean;
  targetLanguage: "en-US" | "zh-CN";
};

/** Mounts the settings view through the plugin registration whose save reply is `state`. */
function mountSaved(state: SavedState) {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const container = document.createElement("div");
  document.body.append(container);
  const saved = {
    configured: state.configured,
    region: state.configured ? "westus" : "",
    tonePerfectConfigured: state.tonePerfectConfigured,
    enVoice: DEFAULT_EN_VOICE,
    zhVoice: DEFAULT_ZH_VOICE,
    targetLanguage: state.targetLanguage,
    firstLanguage: "en",
  };
  let mount: ((target: HTMLElement, signal: AbortSignal) => void) | undefined;
  const cleanup = activate({
    call: async (operation: string) => {
      if (operation === "get-settings" || operation === "save-settings") return saved;
      if (operation === "get-coach-profile") return { targetLanguage: state.targetLanguage, firstLanguage: "en" };
      throw new Error(`Unexpected operation ${operation}`);
    },
    onNotification: () => () => {},
    registerQuestionRenderer: () => () => {},
    registerProblemRenderer: () => () => {},
    registerSettings(registration: PluginSettingsRegistration) {
      if (typeof registration === "function") mount = registration;
      else if ("mount" in registration) mount = registration.mount as (target: HTMLElement, signal: AbortSignal) => void;
      return () => {};
    },
    registerAction: () => () => {},
    placeAction: () => () => {},
    registerView: () => () => {},
  } as unknown as PluginFrontendContext);
  const controller = new AbortController();
  assert.ok(mount);
  mount(container as unknown as HTMLElement, controller.signal);
  return { document, container, controller, cleanup };
}

async function settle(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

function input(container: HTMLElement, id: string): HTMLInputElement {
  const element = container.querySelector(`#${id}`);
  assert.ok(element);
  return element as HTMLInputElement;
}

function submit(document: Document, container: HTMLElement): void {
  const form = container.querySelector("form");
  assert.ok(form);
  const event = document.createEvent("Event");
  event.initEvent("submit", true, true);
  form.dispatchEvent(event);
}

function statusText(container: HTMLElement): string {
  const status = container.querySelector("form .lh-language-coach-settings__status");
  return status?.textContent ?? "";
}

function keyDescription(container: HTMLElement): string {
  const description = container.querySelector(".lh-language-coach-settings__note");
  return description?.textContent ?? "";
}

const STATUS_CASES: [string, SavedState, RegExp][] = [
  ["zh-CN with only a TonePerfect key", { configured: false, tonePerfectConfigured: true, targetLanguage: "zh-CN" }, /^Saved\. Clips are sent to TonePerfect for tone assessment\.$/],
  ["zh-CN with both keys", { configured: true, tonePerfectConfigured: true, targetLanguage: "zh-CN" }, /^Saved\. Clips are sent to TonePerfect for tone assessment\.$/],
  ["zh-CN with only an Azure key", { configured: true, tonePerfectConfigured: false, targetLanguage: "zh-CN" }, /^Saved\. Clips are sent to Azure for pronunciation assessment\.$/],
  ["en-US with an Azure key", { configured: true, tonePerfectConfigured: false, targetLanguage: "en-US" }, /^Saved\. Clips are sent to Azure for pronunciation assessment\.$/],
  ["en-US with both keys", { configured: true, tonePerfectConfigured: true, targetLanguage: "en-US" }, /^Saved\. Clips are sent to Azure for pronunciation assessment\.$/],
  ["en-US with no assessment key", { configured: false, tonePerfectConfigured: false, targetLanguage: "en-US" }, /^Saved\.$/],
];

for (const [name, state, expected] of STATUS_CASES) {
  test(`the save status for ${name} names the receiving service`, async () => {
    const { document, container, controller, cleanup } = mountSaved(state);
    await settle();
    if (state.configured) input(container, "lh-language-coach-key").value = "azure-secret";
    if (state.tonePerfectConfigured) input(container, "lh-language-coach-toneperfect-key").value = "toneperfect-secret";
    submit(document, container);
    await settle();
    assert.match(statusText(container), expected);
    controller.abort();
    cleanup();
  });
}

const DESCRIPTION_CASES: [string, SavedState, RegExp][] = [
  ["zh-CN with a TonePerfect key", { configured: false, tonePerfectConfigured: true, targetLanguage: "zh-CN" }, /^Recorded clips are sent to TonePerfect for tone assessment\./],
  ["zh-CN with both keys", { configured: true, tonePerfectConfigured: true, targetLanguage: "zh-CN" }, /^Recorded clips are sent to TonePerfect for tone assessment\./],
  ["zh-CN with only an Azure key", { configured: true, tonePerfectConfigured: false, targetLanguage: "zh-CN" }, /^Recorded clips are sent to Azure for pronunciation assessment\./],
  ["en-US with a TonePerfect key", { configured: false, tonePerfectConfigured: true, targetLanguage: "en-US" }, /^Recorded clips are sent to Azure for pronunciation assessment\./],
  ["en-US with both keys", { configured: true, tonePerfectConfigured: true, targetLanguage: "en-US" }, /^Recorded clips are sent to Azure for pronunciation assessment\./],
];

for (const [name, state, expected] of DESCRIPTION_CASES) {
  test(`the Azure key description for ${name} names the service receiving clips`, async () => {
    const { container, controller, cleanup } = mountSaved(state);
    await settle();
    assert.match(keyDescription(container), expected);
    controller.abort();
    cleanup();
  });
}
