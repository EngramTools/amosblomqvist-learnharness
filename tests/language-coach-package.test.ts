import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import test from "node:test";

const require = createRequire(import.meta.url);
const yaml = require("js-yaml") as { load(source: string): Record<string, unknown> };
import { packageLanguageCoach } from "../scripts/package-language-coach.mjs";
import { createStoredZip } from "../scripts/create-stored-zip.mjs";
import { validateBuiltManifest, validateBuiltPackage } from "../scripts/plugin-dist-validate.mjs";
import { setupPlugins } from "../scripts/setup-plugins.mjs";
// @ts-ignore untyped plugin build script
import { runBuild } from "../plugins/language-coach/scripts/build.mjs";
import { fixtureFetch, fixturePins } from "../plugins/language-coach/tests/support/vocab-fixture.ts";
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

test("language-coach release package matches local install validation and stock app compatibility", async () => {
	// Real path: packaging compares the realpath of the plugin folder with its dist path (macOS tmp is a symlink).
	const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-language-coach-package-")));
	const output = path.join(scratch, "out");
	const pluginsDirectory = path.join(scratch, "plugins");
	const packageRoot = path.join(scratch, "package-root");
	const realVocab = path.join(root, "plugins", "language-coach", "dist", "vocab", "zh-CN.json");
	const realVocabStamp = () => {
		const stat = fs.statSync(realVocab, { throwIfNoEntry: false });
		return stat && `${stat.ino}:${stat.mtimeMs}`;
	};
	const realVocabBefore = realVocabStamp();
	try {
		setupPlugins(root);
		// The real vocabulary pins need network (the release workflow verifies them); package the fixture build offline,
		// into a scratch root so fixture vocabulary never lands in the plugin's own dist.
		const distDirectory = path.join(packageRoot, "plugins", "language-coach", "dist");
		await runBuild({ distDirectory, cacheDirectory: path.join(scratch, "vocab-cache"), pins: fixturePins, englishPins: fixturePins, fetchFile: fixtureFetch });
		assert.equal(realVocabStamp(), realVocabBefore, "the fixture build must leave plugins/language-coach/dist untouched");
		const packaged = packageLanguageCoach({ root: packageRoot, outputDirectory: output, runBuild: false });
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

type WorkflowStep = { name?: string; uses?: string; run?: string; with?: Record<string, unknown> };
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

/** The `gh` boundary: answers the release and tag-lookup calls from a fixed world and logs every call. */
const GH_STUB = String.raw`
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const world = JSON.parse(fs.readFileSync(process.env.GH_STUB_WORLD, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GH_STUB_LOG, JSON.stringify(args) + "\n");
const refuse = (code) => { console.error("gh stub refused: " + args.join(" ")); process.exit(code); };
const [group, action, name] = args;
if (group === "release" && action === "view") process.exit(world.releases.includes(name) ? 0 : 1);
if (group === "release" && ["create", "upload"].includes(action)) process.exit(0);
if (group !== "api") refuse(99);
if (world.apiFails) refuse(1);
const refs = /^repos\/[^/]+\/[^/]+\/git\/matching-refs\/tags\/(.+)$/.exec(action);
const tagObject = /^repos\/[^/]+\/[^/]+\/git\/tags\/(.+)$/.exec(action);
let body;
if (refs) body = Object.entries(world.tags).filter(([tag]) => tag.startsWith(refs[1])).map(([tag, object]) => ({ ref: "refs/tags/" + tag, object }));
else if (tagObject && world.objects[tagObject[1]]) body = { sha: tagObject[1], object: world.objects[tagObject[1]] };
else refuse(1);
const filter = args.indexOf("--jq");
process.stdout.write(filter < 0 ? JSON.stringify(body) : spawnSync("jq", ["-r", args[filter + 1]], { input: JSON.stringify(body), encoding: "utf8" }).stdout);
`;

type TagObject = { type: string; sha: string };
type GhWorld = { tags?: Record<string, TagObject>; objects?: Record<string, TagObject>; releases?: string[]; apiFails?: boolean };
/** What one execution of the publish shell did: its exit status, output and every `gh` call it made. */
interface PublishRun { status: number | null; output: string; calls: string[][]; writes: string[][] }

const BUILT = "a".repeat(40), OTHER = "b".repeat(40), ANNOTATED = "c".repeat(40), NESTED = "d".repeat(40);
const VERSION = "1.2.3", TAG = `language-coach-v${VERSION}`, ARCHIVE = `dist/language-coach-${VERSION}.zip`;
const commit = (sha: string): TagObject => ({ type: "commit", sha });
const tagged = (sha: string): TagObject => ({ type: "tag", sha });

function publishScript(): string {
	const workflow = yaml.load(fs.readFileSync(path.join(root, ".github", "workflows", "language-coach-release.yml"), "utf8")) as Workflow;
	const step = workflow.jobs?.publish?.steps?.find(candidate => candidate.name === "Publish GitHub release asset");
	assert.ok(step?.run, "the publish job must have the release step");
	return step.run;
}

/** Runs the workflow's own publish shell against the `gh` boundary stub in a throwaway checkout. */
function runPublish(world: GhWorld, trigger: Record<string, string> = { GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main" }): PublishRun {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-release-publish-"));
	try {
		fs.mkdirSync(path.join(dir, "bin"));
		fs.writeFileSync(path.join(dir, "bin", "gh"), `#!${process.execPath}\n${GH_STUB}`, { mode: 0o755 });
		fs.writeFileSync(path.join(dir, "world.json"), JSON.stringify({ tags: {}, objects: {}, releases: [], ...world }));
		fs.mkdirSync(path.join(dir, "plugins", "language-coach", "dist"), { recursive: true });
		fs.writeFileSync(path.join(dir, "plugins", "language-coach", "dist", "manifest.json"), JSON.stringify({ version: VERSION }));
		fs.mkdirSync(path.join(dir, "dist"));
		fs.writeFileSync(path.join(dir, ARCHIVE), "zip");
		const env = {
			NODE_ENV: "test" as const, PATH: `${path.join(dir, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
			GH_REPO: "fork/learnharness", GITHUB_SHA: BUILT,
			GH_STUB_WORLD: path.join(dir, "world.json"), GH_STUB_LOG: path.join(dir, "gh.log"),
			...trigger,
		};
		const result = spawnSync("bash", ["-e", "-c", publishScript()], { cwd: dir, encoding: "utf8", env });
		const logged = fs.existsSync(env.GH_STUB_LOG) ? fs.readFileSync(env.GH_STUB_LOG, "utf8") : "";
		const calls = logged.split("\n").filter(Boolean).map(line => JSON.parse(line) as string[]);
		const writes = calls.filter(([group, action]) => group === "release" && ["create", "upload"].includes(action ?? ""));
		return { status: result.status, output: result.stdout + result.stderr, calls, writes };
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const verb = (run: PublishRun, action: string) => run.calls.find(([group, name]) => group === "release" && name === action);

function assertPublished(run: PublishRun, { created }: { created: boolean }) {
	assert.equal(run.status, 0, run.output);
	const create = verb(run, "create");
	assert.equal(create !== undefined, created, "release creation must match whether a release already existed");
	if (create) assert.equal(create[create.indexOf("--target") + 1], BUILT, "a new release must be bound to the built commit");
	assert.deepEqual(verb(run, "upload"), ["release", "upload", TAG, ARCHIVE, "--clobber"]);
}

function assertRefused(run: PublishRun) {
	assert.notEqual(run.status, 0, "the publish step must fail");
	assert.deepEqual(run.writes, [], "no release or asset write may precede a failed verification");
}

test("a new release tag is created at the built commit, not at the default branch head", () => {
	// A tag that merely shares the prefix of this one is not this tag.
	assertPublished(runPublish({ tags: { [`${TAG}0`]: commit(OTHER) } }), { created: true });
});

const BOUND_TAGS: Record<string, GhWorld> = {
	lightweight: { tags: { [TAG]: commit(BUILT) } },
	annotated: { tags: { [TAG]: tagged(ANNOTATED) }, objects: { [ANNOTATED]: commit(BUILT) } },
	"nested annotated": { tags: { [TAG]: tagged(ANNOTATED) }, objects: { [ANNOTATED]: tagged(NESTED), [NESTED]: commit(BUILT) } },
};
const MOVED_TAGS: Record<string, GhWorld> = {
	lightweight: { tags: { [TAG]: commit(OTHER) } },
	annotated: { tags: { [TAG]: tagged(ANNOTATED) }, objects: { [ANNOTATED]: commit(OTHER) } },
	"nested annotated": { tags: { [TAG]: tagged(ANNOTATED) }, objects: { [ANNOTATED]: tagged(NESTED), [NESTED]: commit(OTHER) } },
	"non-commit": { tags: { [TAG]: { type: "tree", sha: BUILT } } },
};

for (const [kind, world] of Object.entries(BOUND_TAGS)) {
	test(`a ${kind} tag on the built commit is reused on a re-run with its release`, () => {
		assertPublished(runPublish({ ...world, releases: [TAG] }), { created: false });
	});
	test(`a ${kind} tag on the built commit gets its missing release at that commit`, () => {
		assertPublished(runPublish(world, { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: TAG }), { created: true });
	});
}

for (const [kind, world] of Object.entries(MOVED_TAGS)) {
	test(`a ${kind} tag on another commit is refused before any asset write`, () => {
		assertRefused(runPublish({ ...world, releases: [TAG] }));
	});
	test(`a ${kind} tag on another commit is refused even though it has no release yet`, () => {
		assertRefused(runPublish(world));
	});
}

test("a release whose tag does not exist is refused rather than uploaded to", () => {
	assertRefused(runPublish({ releases: [TAG] }));
});

test("a failing tag lookup stops the publish before any write", () => {
	assertRefused(runPublish({ apiFails: true }));
});

test("a pushed tag that is not the manifest version is refused before any lookup", () => {
	const run = runPublish({}, { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "language-coach-v9.9.9" });
	assertRefused(run);
	assert.deepEqual(run.calls, []);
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
	assert.ok(readme.includes("Remove TonePerfect key"), "the key removal path must stay documented");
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
