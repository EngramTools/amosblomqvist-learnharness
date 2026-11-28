import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const yaml = require("js-yaml") as { load(source: string): Record<string, unknown> };
import { packageLanguageCoach } from "../scripts/package-language-coach.mjs";
import { createStoredZip } from "../scripts/create-stored-zip.mjs";
import { validateBuiltManifest, validateBuiltPackage } from "../scripts/plugin-dist-validate.mjs";
import { setupPlugins } from "../scripts/setup-plugins.mjs";
import { parsePluginManifest } from "../src/core/plugins.ts";

const root = path.resolve(import.meta.dirname, "..");
const STOCK_APP = "0.7.0";

/** Independent ZIP reader, not the production encoder. */
function unzip(bytes: Buffer) {
	const result = new Map<string, Buffer>();
	let offset = 0;
	while (bytes.readUInt32LE(offset) === 0x04034b50) {
		const size = bytes.readUInt32LE(offset + 18);
		const nameLength = bytes.readUInt16LE(offset + 26);
		const name = bytes.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
		result.set(name, bytes.subarray(offset + 30 + nameLength, offset + 30 + nameLength + size));
		offset += 30 + nameLength + size;
	}
	return result;
}

function extractZip(archive: string, pluginsDirectory: string) {
	for (const [name, data] of unzip(fs.readFileSync(archive))) {
		const target = path.join(pluginsDirectory, ...name.split("/"));
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, data);
	}
}

test("language-coach release package matches local install validation and stock app compatibility", () => {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-language-coach-package-"));
	const output = path.join(scratch, "out");
	const pluginsDirectory = path.join(scratch, "plugins");
	try {
		setupPlugins(root);
		const packaged = packageLanguageCoach({ root, outputDirectory: output, runBuild: true });
		assert.match(path.basename(packaged.archive), /^language-coach-\d+\.\d+\.\d+\.zip$/);
		assert.equal(path.basename(packaged.archive), `language-coach-${packaged.manifest.version}.zip`);
		fs.mkdirSync(pluginsDirectory, { recursive: true });
		extractZip(packaged.archive, pluginsDirectory);
		const pluginRoot = path.join(pluginsDirectory, "language-coach");
		const installedDist = path.join(pluginRoot, "dist");
		assert.equal(fs.existsSync(path.join(installedDist, "manifest.json")), true);
		const local = validateBuiltPackage(pluginRoot);
		assert.equal(local.manifest.id, "language-coach");
		const host = parsePluginManifest(JSON.parse(fs.readFileSync(path.join(installedDist, "manifest.json"), "utf8")), "language-coach", STOCK_APP);
		assert.doesNotThrow(() => validateBuiltManifest(local.root, local.dist));
		assert.equal(host.id, "language-coach");
		const backend = fs.readFileSync(path.join(installedDist, "backend.cjs"), "utf8");
		const frontend = fs.readFileSync(path.join(installedDist, "main.js"), "utf8");
		for (const bundle of [backend, frontend]) {
			assert.doesNotMatch(bundle, /node_modules\//, "bundle must not reference node_modules");
			assert.doesNotMatch(bundle, /["'](?:pinyin-pro|cmudict)(?:\/|["'])/i, "data libraries must be bundled");
		}
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
});

test("fork language-coach workflow does not share upstream desktop release triggers", () => {
	type Workflow = { on?: Record<string, unknown> };
	const fork = yaml.load(fs.readFileSync(path.join(root, ".github", "workflows", "language-coach-release.yml"), "utf8")) as Workflow;
	const release = yaml.load(fs.readFileSync(path.join(root, ".github", "workflows", "release.yml"), "utf8")) as Workflow;
	const notify = yaml.load(fs.readFileSync(path.join(root, ".github", "workflows", "notify-website.yml"), "utf8")) as { on?: { release?: unknown } };
	const forkTags = fork.on?.push as { tags?: string[] } | undefined;
	assert.deepEqual(forkTags?.tags, ["language-coach-v*"]);
	const upstreamTags = (release.on?.push as { tags?: string[] } | undefined)?.tags;
	assert.deepEqual(upstreamTags, ["v*"]);
	assert.equal((forkTags?.tags ?? []).some(tag => tag === "v*" || tag === "v**"), false);
	assert.equal(notify.on?.release != null, true);
	assert.match(fs.readFileSync(path.join(root, ".github", "workflows", "language-coach-release.yml"), "utf8"), /repository\s*!=\s*['"]amosblomqvist\/learnharness['"]/);
});

test("fork workflow packages through the shared script", () => {
	const workflow = fs.readFileSync(path.join(root, ".github", "workflows", "language-coach-release.yml"), "utf8");
	assert.match(workflow, /node scripts\/package-language-coach\.mjs/);
});

type WorkflowStep = { uses?: string; run?: string; with?: Record<string, unknown> };
type WorkflowJob = { permissions?: Record<string, unknown>; steps?: WorkflowStep[]; needs?: string };
type Workflow = { permissions?: Record<string, unknown>; jobs?: Record<string, WorkflowJob> };

test("the fork release workflow grants write only on the release job", () => {
	const workflow = yaml.load(fs.readFileSync(path.join(root, ".github", "workflows", "language-coach-release.yml"), "utf8")) as Workflow;
	assert.deepEqual(workflow.permissions, { contents: "read" });
	const jobs = workflow.jobs ?? {};
	const packaging = jobs.package;
	const publish = jobs.publish;
	assert.ok(packaging && publish, "packaging and publishing must run in separate jobs");
	assert.deepEqual(packaging.permissions, { contents: "read" });
	assert.deepEqual(publish.permissions, { contents: "write" });
	assert.equal(publish.needs, "package");
	const checkout = packaging.steps?.find(step => step.uses?.startsWith("actions/checkout"));
	assert.equal(checkout?.with?.["persist-credentials"], false, "checkout must not persist credentials");
	for (const step of packaging.steps ?? []) {
		assert.notEqual(step.run?.includes("gh release"), true, "packaging must not publish");
	}
	// The write-scoped job only publishes; it never installs dependencies or builds.
	const scripts = (publish.steps ?? []).map(step => step.run).filter((run): run is string => typeof run === "string");
	assert.equal(scripts.length, 1);
	assert.match(scripts[0] ?? "", /gh release/);
});

test("the stored zip refuses an archive that would overflow the 32-bit offset fields", () => {
	const entries = [
		{ name: "a.txt", data: Buffer.alloc(60) },
		{ name: "b.txt", data: Buffer.alloc(60) },
	];
	// One entry fits the budget; the second would push the central-directory offset past it.
	assert.doesNotThrow(() => createStoredZip([entries[0]], { limit: 150 }));
	assert.throws(() => createStoredZip(entries, { limit: 150 }), /ZIP32 limit exceeded/);
});

test("the language-coach README documents every desktop platform and where the licence ships", () => {
	const readme = fs.readFileSync(path.join(root, "plugins", "language-coach", "README.md"), "utf8");
	for (const platform of ["### macOS", "### Windows", "### Linux"]) assert.ok(readme.includes(platform), platform);
	assert.ok(readme.includes("language-coach/dist/LICENSE"), "the README must say where the licence ships");
	assert.ok(readme.includes("data/settings.json"), "the key removal path must stay documented");
	const reference = readme.slice(readme.indexOf("## Settings reference"));
	assert.doesNotMatch(reference, /^\s*-\s+Azure/m, "the settings reference must not restate the credentials bullets");
	assert.match(reference, /#azure-and-toneperfect-credentials/, "the settings reference must link to the credentials section");
});

test("the language-coach README keeps balanced fences, one apostrophe style and a final newline", () => {
	const readme = fs.readFileSync(path.join(root, "plugins", "language-coach", "README.md"), "utf8");
	assert.ok(readme.endsWith("\n"), "the README must end with a newline");
	assert.doesNotMatch(readme, /’/, "the README must use straight apostrophes");
	const fences = readme.split("\n").filter(line => line.trim().startsWith("```"));
	assert.equal(fences.length % 2, 0, "the README code fences must be balanced");
});

test("the authoring guide names the installer script it asks projects to add", () => {
	const guide = fs.readFileSync(path.join(root, "docs", "plugin-authoring.md"), "utf8");
	assert.match(guide, /Add the `install:local` script/);
});
