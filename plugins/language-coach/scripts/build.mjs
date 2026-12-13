import * as fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildVocab, ENGLISH_PINS, MANDARIN_PINS } from "./vocab-build.mjs";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));

async function downloadFile(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download of ${url} failed with status ${response.status}.`);
  return new Uint8Array(await response.arrayBuffer());
}

export async function runBuild({
  rootDirectory = pluginRoot,
  distDirectory = path.join(rootDirectory, "dist"),
  cacheDirectory = path.join(rootDirectory, ".vocab-cache"),
  pins = MANDARIN_PINS,
  englishPins = ENGLISH_PINS,
  fetchFile = downloadFile,
} = {}) {
  const root = rootDirectory;
  const output = distDirectory;
  try {
    if (fs.lstatSync(output).isSymbolicLink()) throw new Error("Refusing to build into a linked directory.");
    try { fs.lstatSync(path.join(output, "data")); throw new Error("Refusing to build over plugin data. Move it to a safe location first."); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  // Vocabulary first, outside dist: a failed download or pin must leave the previous dist intact.
  const staging = `${output}.vocab-staging`;
  fs.rmSync(staging, { recursive: true, force: true });
  await buildVocab({ cacheDirectory, outputDirectory: staging, fetchFile, pins, englishPins });
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(output, { recursive: true });
  const common = { bundle: true, target: "es2022", minify: true, legalComments: "eof", logLevel: "warning", absWorkingDir: root };
  await build({ ...common, entryPoints: { main: "src/main.ts" }, outdir: output, format: "esm", platform: "browser", splitting: true, chunkNames: "assets/[name]-[hash]" });
  // The backend bundle is CommonJS: `import.meta.url` becomes the bundle's own file name, so the plugin finds the
  // dictionary file the build ships next to it.
  await build({ ...common, entryPoints: ["src/backend.ts"], outfile: path.join(output, "backend.cjs"), format: "cjs", platform: "node", define: { "import.meta.url": "__filename" } });
  for (const [from, to] of [["manifest.json", "manifest.json"], ["src/styles.css", "styles.css"], ["README.md", "README.md"], ["LICENSE", "LICENSE"], ["FSRS-LICENSE.txt", "FSRS-LICENSE.txt"]]) {
    fs.copyFileSync(path.join(root, from), path.join(output, to));
  }
  // The passage checker loads the `modern` segmentation dictionary at runtime, so the release ships it next to the bundle.
  fs.copyFileSync(path.join(root, "node_modules", "@pinyin-pro", "data", "json", "modern.json"), path.join(output, "modern.json"));
  fs.rmSync(path.join(output, "vocab"), { recursive: true, force: true });
  fs.renameSync(staging, path.join(output, "vocab"));
  console.log(`Built ${output}`);
}

/** Whether `scriptPath` (process.argv[1]) names this file, also through a symlink: Node resolves symlinks for import.meta.url only. */
export function isBuildEntry(scriptPath = process.argv[1]) {
  if (!scriptPath) return false;
  try {
    return fs.realpathSync(scriptPath) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

if (isBuildEntry()) await runBuild();
