import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { browserTestSkipReason } from "../../../tests/helpers/browser-availability.ts";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]+)\\}`));
  assert.ok(match, selector);
  return match[1]!;
}

const PREFIX_ONLY = /^\.lh-coach-(?:speaking|read-or-listen)/;

test("speaking and read-or-listen rules stay under their prefixes", () => {
  const selectors = [...css.matchAll(/\.lh-coach-[^{\s,]+/g)].map(match => match[0]);
  const newSelectors = selectors.filter(selector => PREFIX_ONLY.test(selector));
  assert.ok(newSelectors.length > 0);
  for (const selector of newSelectors) assert.match(selector, PREFIX_ONLY, selector);
});

test("read-or-listen roots lay out as columns with theme tokens", () => {
  assert.match(rule(".lh-coach-read-or-listen"), /display:\s*flex/);
  assert.match(rule(".lh-coach-read-or-listen__status"), /var\(--muted-foreground/);
  assert.match(rule(".lh-coach-read-or-listen__error"), /var\(--destructive/);
  assert.match(rule(".lh-coach-read-or-listen [hidden]"), /display:\s*none/);
});

test("speaking offer and step lay out controls with visible focus", () => {
  assert.match(rule(".lh-coach-speaking-offer__button"), /var\(--border/);
  assert.match(rule(".lh-coach-speaking-offer__button:focus-visible"), /outline:/);
  assert.match(rule(".lh-coach-speaking"), /flex-direction:\s*column/);
  assert.match(rule(".lh-coach-speaking__choice"), /display:\s*flex/);
  assert.match(rule(".lh-coach-speaking__picker:focus-visible"), /outline:/);
  assert.match(rule(".lh-coach-speaking [hidden]"), /display:\s*none/);
});

test("browser script exits nonzero when layout assertions fail", { skip: browserTestSkipReason() }, () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.join(here, "view-styles.browser.mjs");
  const run = spawnSync(process.execPath, ["--import", "tsx", script], {
    encoding: "utf8",
    env: { ...process.env, LH_VIEW_STYLES_TEST_NO_CSS: "1" },
  });
  assert.notEqual(run.status, 0, "layout failure must not pass silently");
  const line = run.stdout.trim().split("\n").find(row => row.startsWith("{")) ?? "";
  if (line) {
    const payload = JSON.parse(line) as { skipped?: string };
    assert.equal(payload.skipped, undefined, "real failures must not report skipped");
  }
});

test("browser screenshots show laid-out speaking and read-or-listen states", { skip: browserTestSkipReason() }, () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.join(here, "view-styles.browser.mjs");
  const run = spawnSync(process.execPath, ["--import", "tsx", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const line = run.stdout.trim().split("\n").find(row => row.startsWith("{")) ?? "";
  const payload = JSON.parse(line) as { skipped?: string; evidence?: string; scenes?: string[] };
  if (payload.skipped !== undefined) return;
  assert.ok(payload.evidence);
  assert.equal(payload.scenes?.length, 6);
});