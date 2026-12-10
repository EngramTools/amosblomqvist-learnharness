import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runBuild } from "../../scripts/build.mjs";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "vocab");
const sha = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
const hskBytes = fs.readFileSync(path.join(fixtures, "hsk3_words.json"));
const cedictBytes = fs.readFileSync(path.join(fixtures, "cedict.json"));

export const fixturePins = {
  hsk: { name: "hsk3_words.json", url: "https://fixture.invalid/hsk", sha256: sha(hskBytes) },
  cedict: { name: "cedict.json", url: "https://fixture.invalid/cedict", sha256: sha(cedictBytes) },
};

/** Serves the committed fixtures by URL; any other URL is an error. */
export const fixtureFetch = async (url: string): Promise<Uint8Array> => {
  if (url === fixturePins.hsk.url) return hskBytes;
  if (url === fixturePins.cedict.url) return cedictBytes;
  throw new Error(`unexpected download ${url}`);
};

export function tempFolder(prefix: string, cleanup: string[]): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(directory);
  return directory;
}

/** The production build entry run over the fixtures; returns the dist folder. */
export async function buildFixtureDist(cleanup: string[]): Promise<string> {
  const root = tempFolder("vocab-dist-", cleanup);
  const distDirectory = path.join(root, "dist");
  await runBuild({ distDirectory, cacheDirectory: path.join(root, "cache"), pins: fixturePins, fetchFile: fixtureFetch });
  return distDirectory;
}
