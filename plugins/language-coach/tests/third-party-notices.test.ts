import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (...parts: string[]) => fs.readFileSync(path.join(root, ...parts), "utf8");
const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const readme = read("README.md");
const readmeFlat = squash(readme);
const dependencies = Object.keys(JSON.parse(read("package.json")).dependencies as Record<string, string>);

const BUILD_TIMEOUT_MS = 300_000;

/** Runs a node script under a wall-clock bound, so a stalled child fails the run instead of hanging it. */
function runNodeScript(args: string[], timeout: number = BUILD_TIMEOUT_MS) {
  return execFileSync("node", args, { cwd: root, stdio: "pipe", timeout, killSignal: "SIGKILL" });
}

function installedLicence(name: string): string {
  const dir = path.join(root, "node_modules", name);
  const file = fs.readdirSync(dir).find((f) => /^licen[cs]e(\.md)?$/i.test(f));
  assert.ok(file, `${name} carries no LICENSE or LICENSE.md`);
  return fs.readFileSync(path.join(dir, file), "utf8");
}

/** The copyright line with a trailing ` <email>`, ` (email)` or bare address removed. */
function copyrightLine(licence: string): string {
  const line = licence.split("\n").find((l) => /^copyright/i.test(l.trim()));
  assert.ok(line, "no copyright line");
  return line.trim().replace(/\s+(<[^>]*>|\([^)]*\)|\S+@\S+)$/, "");
}

describe("third-party notices", () => {
  it("has a bold README bullet for every runtime dependency", () => {
    const section = readme.slice(readme.indexOf("### Third-party notices"));
    const bold = [...section.matchAll(/^- \*\*(.+?)\*\*/gm)].map((m) => m[1]);
    for (const name of dependencies) assert.ok(bold.includes(name), `README lacks a notice for ${name}`);
  });

  for (const name of ["pinyin-pro", "cmu-pronouncing-dictionary"]) {
    it(`README carries the installed ${name} licence text and copyright`, () => {
      const licence = installedLicence(name);
      const start = licence.indexOf("Permission");
      assert.ok(start >= 0, "no Permission paragraph");
      const body = licence.slice(start);
      assert.ok(readmeFlat.includes(squash(body)), `README drifted from ${name} licence`);
      assert.ok(readmeFlat.includes(squash(copyrightLine(licence))), `README lacks ${name} copyright`);
    });
  }

  it("FSRS-LICENSE.txt contains the installed ts-fsrs licence", () => {
    assert.ok(squash(read("FSRS-LICENSE.txt")).includes(squash(installedLicence("ts-fsrs"))));
  });

  // No installed package carries the CMUdict BSD notice; source: https://github.com/cmusphinx/cmudict
  it("README pins the CMUdict copyright and redistribution clauses", () => {
    for (const text of [
      "Copyright (C) 1993-2015 Carnegie Mellon University",
      "Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.",
      "Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.",
    ]) assert.ok(readmeFlat.includes(text), `README lacks: ${text}`);
  });

  // Deliberate real-time check: the wall-clock bound of a child process is the behaviour under
  // test, and fake timers cannot drive a subprocess.
  it("bounds the build subprocess so a stalled download fails instead of hanging the run", () => {
    assert.throws(
      () => runNodeScript(["-e", "setTimeout(() => {}, 5000)"], 500),
      (error: NodeJS.ErrnoException) => error.code === "ETIMEDOUT",
    );
  });

  it("the build ships the notices in dist", { timeout: 300_000 }, () => {
    runNodeScript(["scripts/build.mjs"]);
    for (const file of ["README.md", "LICENSE", "FSRS-LICENSE.txt"]) {
      assert.ok(fs.existsSync(path.join(root, "dist", file)), `dist/${file} missing`);
    }
    const built = squash(read("dist", "README.md"));
    for (const line of ["2022-present zh-lx", "2015 Zeke Sikelianos", "1993-2015 Carnegie Mellon University"]) {
      assert.ok(built.includes(`Copyright (c) ${line}`) || built.includes(`Copyright (C) ${line}`), `dist README lacks ${line}`);
    }
  });
});
