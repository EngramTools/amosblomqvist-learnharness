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
const cefrjBytes = fs.readFileSync(path.join(fixtures, "cefrj.xlsx"));
const ecdictBytes = fs.readFileSync(path.join(fixtures, "ecdict.csv"));

export const fixturePins = {
  hsk: { name: "hsk3_words.json", url: "https://fixture.invalid/hsk", sha256: sha(hskBytes) },
  cedict: { name: "cedict.json", url: "https://fixture.invalid/cedict", sha256: sha(cedictBytes) },
  cefrj: { name: "cefrj.xlsx", url: "https://fixture.invalid/cefrj", sha256: sha(cefrjBytes) },
  ecdict: { name: "ecdict.csv", url: "https://fixture.invalid/ecdict", sha256: sha(ecdictBytes) },
};

/** Serves the committed fixtures by URL; any other URL is an error. */
export const fixtureFetch = async (url: string): Promise<Uint8Array> => {
  for (const pin of Object.values(fixturePins)) if (url === pin.url) {
    return fs.readFileSync(path.join(fixtures, pin.name));
  }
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
  await runBuild({ distDirectory, cacheDirectory: path.join(root, "cache"), pins: fixturePins, englishPins: fixturePins, fetchFile: fixtureFetch });
  return distDirectory;
}
