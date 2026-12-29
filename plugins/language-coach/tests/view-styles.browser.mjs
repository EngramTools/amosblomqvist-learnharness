import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import { realHeadless, withBrowserPage } from "../../../src/agent/subagents/headless.ts";
import { mountLanguageCoachSettings } from "../src/settings-view.ts";

if (!realHeadless.available()) {
  console.log(JSON.stringify({ skipped: realHeadless.unavailableReason() }));
  process.exit(0);
}

const root = fileURLToPath(new URL("../", import.meta.url));
const styles =
  process.env.LH_VIEW_STYLES_TEST_NO_CSS === "1"
    ? ""
    : fs.readFileSync(path.join(root, "src/styles.css"), "utf8");
const evidence = process.env.LH_VIEW_STYLES_EVIDENCE ?? path.join(root, "tests/evidence/issue-103");
fs.mkdirSync(evidence, { recursive: true });

const theme = `:root{--background:#141414;--foreground:#e8e8e8;--card:#1c1c1c;--border:rgba(127,127,127,0.35);--muted:rgba(127,127,127,0.15);--muted-foreground:#9a9a9a;--destructive:#e57373;--ring:#a0a0a0;--primary:#e6e6e6;--primary-foreground:#141414;--accent:rgba(127,127,127,0.2);}body{margin:0;padding:1.25rem;background:var(--background);color:var(--foreground);font-family:system-ui,sans-serif;font-size:14px;line-height:1.5;}.fixture{max-width:40rem;margin-bottom:2rem;}.fixture h2{margin:0 0 0.5rem;font-size:0.75rem;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:var(--muted-foreground);}`;

const recorder = `<div class="lh-coach-read-aloud-editor"><div class="lh-coach-read-aloud-editor__actions"><button type="button" class="lh-coach-read-aloud-editor__record">Record</button><button type="button" class="lh-coach-read-aloud-editor__stop">Stop</button></div><div class="lh-coach-read-aloud-editor__status" role="status">Record yourself reading the text before submitting.</div></div>`;

// The host strips native control styles (Tailwind preflight); without this the browser's own borders hide the defect.
const hostReset = "button,input,select,textarea{margin:0;padding:0;border:0 solid;background:transparent;font:inherit;color:inherit;}";

/** The real settings page: saved settings load, so Stop and Play reference start in their real states. */
async function settingsMarkup() {
  const { document } = parseHTML("<html><body></body></html>");
  const replies = {
    "get-settings": { configured: false, region: "westus", tonePerfectConfigured: true },
    "get-coach-profile": { targetLanguage: "zh-CN", firstLanguage: "en" },
    "get-learner-profile": { locale: "zh-CN", workingLevel: null, levelLabel: null, interests: [], needsInterests: true, levelOptions: [] },
  };
  const controller = new AbortController();
  mountLanguageCoachSettings(document.body, { call: async operation => replies[operation], onNotification: () => () => {} }, controller.signal);
  await new Promise(resolve => setTimeout(resolve, 20));
  const markup = document.body.innerHTML;
  controller.abort();
  return markup;
}

const readAloudRecorder = `<div class="lh-coach-read-aloud-editor"><div class="lh-coach-read-aloud-editor__actions"><button type="button" class="lh-coach-read-aloud-editor__record lh-coach-button">Record</button><button type="button" class="lh-coach-read-aloud-editor__stop lh-coach-button" disabled>Stop</button></div><div class="lh-coach-read-aloud-editor__status" role="status">Record yourself reading the text before submitting.</div></div>`;

const passageReady = `<div class="lh-coach-passage"><div class="lh-coach-read-aloud__label">Read this passage</div><p class="lh-coach-passage__text">The ferry crosses the harbor each morning.</p></div><div class="lh-coach-passage-questions"><fieldset class="lh-coach-passage-questions__item"><legend class="lh-coach-passage-questions__prompt">Where does the ferry go?</legend><label class="lh-coach-passage-questions__option"><input type="radio" name="q0" checked>North</label></fieldset></div><button type="button">Check answers</button>`;

const light =
  process.env.LH_VIEW_STYLES_THEME === "light"
    ? ":root{--background:#fff;--foreground:#1a1a1a;--card:#f7f7f7;--border:#d4d4d4;--muted-foreground:#666;--primary:#1a1a1a;--primary-foreground:#fff;--accent:#ececec;}"
    : "";

const scenes = [
  ["read-or-listen-writing", `<div class="lh-coach-read-or-listen"><p class="lh-coach-read-or-listen__status" role="status">Writing a passage…</p></div>`],
  ["read-or-listen-error", `<div class="lh-coach-read-or-listen"><p class="lh-coach-read-or-listen__error" role="alert">The model is unavailable.</p><button type="button">Retry</button></div>`],
  ["read-or-listen-ready", `<div class="lh-coach-read-or-listen"><div class="lh-coach-read-or-listen__passage">${passageReady}</div></div>`],
  ["read-or-listen-graded", `<div class="lh-coach-read-or-listen"><div class="lh-coach-read-or-listen__result"><p class="lh-coach-passage-result__score">Score: 3/3</p><div class="lh-coach-speaking-offer"><button type="button" class="lh-coach-speaking-offer__button">Practise speaking these words</button></div></div></div>`],
  ["speaking-offer", `<div class="lh-coach-speaking-offer"><button type="button" class="lh-coach-speaking-offer__button">Practise speaking these words</button></div>`],
  ["speaking-result", `<div class="lh-coach-speaking-offer"><button type="button" class="lh-coach-speaking-offer__button" disabled>Practise speaking these words</button><div class="lh-coach-speaking"><div class="lh-coach-speaking__word"><div class="lh-coach-read-aloud__label">Say: ferry</div>${recorder}</div><div class="lh-coach-speaking__sentence"><div class="lh-coach-read-aloud__label">Now say a sentence with one of the words</div><label class="lh-coach-speaking__choice"><input class="lh-coach-speaking__picker" type="radio" name="w" checked>ferry</label>${recorder}<div class="lh-coach-speaking__turn"><p class="lh-coach-speaking__recognised">We took the ferry across the bay.</p><p class="lh-coach-speaking__understood">Used the word</p><p class="lh-coach-speaking__units">ferry: f 90 · ɛ 90</p><p class="lh-coach-speaking__scores">Accuracy 88 · Fluency 91</p></div></div></div></div>`],
  ["settings-page", await settingsMarkup()],
  ["read-aloud-recorder", readAloudRecorder],
];

const body = scenes.map(([name, markup]) => `<section class="fixture" data-scene="${name}"><h2>${name}</h2>${markup}</section>`).join("");
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${theme}${light}${hostReset}${styles}</style></head><body>${body}</body></html>`;

const server = http.createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(html);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

let browser;
try {
  await withBrowserPage(async page => {
    browser = page.browser();
    await page.goto(origin, { waitUntil: "networkidle0" });
    const layout = await page.evaluate(() => {
      const read = selector => {
        const node = document.querySelector(selector);
        if (!node) return { missing: selector };
        const style = getComputedStyle(node);
        return { display: style.display, flexDirection: style.flexDirection };
      };
      return {
        readOrListen: read(".lh-coach-read-or-listen"),
        speaking: read(".lh-coach-speaking"),
        offerButton: read(".lh-coach-speaking-offer__button"),
      };
    });
    assert.equal(layout.readOrListen.display, "flex");
    assert.equal(layout.readOrListen.flexDirection, "column");
    assert.equal(layout.speaking.display, "flex");
    assert.equal(layout.offerButton.display, "block");

    const controls = await page.evaluate(() =>
      [...document.querySelectorAll('[data-scene="settings-page"] :is(button,input,select), [data-scene="read-aloud-recorder"] button')].map(node => {
        const style = getComputedStyle(node);
        return {
          name: node.id || node.textContent || node.placeholder,
          disabled: node.disabled,
          visible: (style.borderTopStyle !== "none" && parseFloat(style.borderTopWidth) > 0) || style.backgroundColor !== "rgba(0, 0, 0, 0)",
          look: `${style.opacity} ${style.borderTopStyle}`,
        };
      }),
    );
    assert.ok(controls.some(control => control.disabled));
    const enabledLooks = new Set(controls.filter(control => !control.disabled).map(control => control.look));
    for (const control of controls) {
      assert.ok(control.visible, `${control.name} has no visible border or background`);
      if (control.disabled) assert.ok(!enabledLooks.has(control.look), `disabled ${control.name} looks enabled`);
    }
    const tops = await page.$$eval(".lh-language-coach-settings__recorder-actions button", nodes => nodes.map(node => node.offsetTop));
    assert.equal(new Set(tops).size, 1, "settings recorder buttons share a row");

    for (const [name] of scenes) {
      const handle = await page.$(`[data-scene="${name}"]`);
      const file = path.join(evidence, `${name}.png`);
      await handle.screenshot({ path: file });
      assert.ok(fs.statSync(file).size > 1000, file);
    }
    console.log(JSON.stringify({ evidence, scenes: scenes.map(([name]) => name) }));
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
} finally {
  server.close();
  // The shared headless helper stays resident and keeps the event loop alive, so quit it here.
  await browser?.close();
}