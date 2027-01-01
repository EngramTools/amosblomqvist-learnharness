import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const yaml = require("js-yaml") as { load(source: string): Record<string, unknown> };

const root = path.resolve(import.meta.dirname, "..");
const script = path.join(root, "scripts", "publish-language-coach-mirror.mjs");
const MIRROR = "EngramTools/learnharness-language-coach";
const MIRROR_TOKEN = "fake-mirror-token";
const FORK_TOKEN = "fake-fork-token";
const VERSION = "1.2.3";
const TAG = `v${VERSION}`;
const FORK_TAG = `language-coach-v${VERSION}`;
const ARCHIVE = `dist/language-coach-${VERSION}.zip`;
const BUILT = "a".repeat(40);
const MAIN_HEAD = "f".repeat(40);
const FORK_DIGEST = "sha256:" + "d1".repeat(32);
const MATCH_DIGEST = FORK_DIGEST;
const MIRROR_DIGEST_MISMATCH = "sha256:" + "e2".repeat(32);

/** The `gh` boundary: answers from a JSON world file and logs args plus GH_TOKEN. */
const GH_STUB = String.raw`
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const world = JSON.parse(fs.readFileSync(process.env.GH_STUB_WORLD, "utf8"));
const args = process.argv.slice(2);
const input = args.includes("--input") ? JSON.parse(fs.readFileSync(0, "utf8")) : undefined;
fs.appendFileSync(process.env.GH_STUB_LOG, JSON.stringify({ args, token: process.env.GH_TOKEN ?? "", input }) + "\n");
const refuse = (code) => { console.error("gh stub refused: " + args.join(" ")); process.exit(code); };
const [group, action, name] = args;
const mirror = world.mirrorRepo;
const fork = world.forkRepo;

function repoFromApiPath(segment) {
  const match = /^repos\/([^/]+\/[^/]+)\//.exec(segment);
  return match ? match[1] : "";
}

function jq(body, filter) {
  return spawnSync("jq", ["-r", filter], { input: JSON.stringify(body), encoding: "utf8" }).stdout.trim();
}

if (group === "release") {
  const repoFlag = args.indexOf("--repo");
  const releaseRepo = repoFlag >= 0 ? args[repoFlag + 1] : fork;
  if (action === "view") {
    const names = releaseRepo === mirror ? world.mirrorReleaseNames : world.releaseNames;
    process.exit(names?.[name] ? 0 : 1);
  }
  if (action === "create") {
    if (world.mirrorReleases?.[name]) refuse(1);
    world.writes = world.writes ?? [];
    world.writes.push(args.slice());
    world.mirrorReleaseNames = world.mirrorReleaseNames ?? {};
    world.mirrorReleaseNames[name] = true;
    world.mirrorReleases = world.mirrorReleases ?? {};
    const assetName = "language-coach-" + world.manifestVersion + ".zip";
    world.mirrorReleases[name] = {
      assets: [{ name: assetName, digest: world.assetDigest ?? "d1" + "d1".repeat(31) }],
    };
    fs.writeFileSync(process.env.GH_STUB_WORLD, JSON.stringify(world));
    process.exit(0);
  }
  if (action === "upload") {
    world.writes = world.writes ?? [];
    world.writes.push(args.slice());
    if (!world.mirrorReleases?.[name]) refuse(1);
    world.mirrorReleases[name].assets = [{
      name: "language-coach-" + world.manifestVersion + ".zip",
      digest: world.assetDigest,
    }];
    fs.writeFileSync(process.env.GH_STUB_WORLD, JSON.stringify(world));
    process.exit(0);
  }
}

if (group === "api") {
  const pathArg = action;
  const repo = repoFromApiPath(pathArg);
  const isWrite = args.includes("-X") && ["POST", "PATCH"].includes(args[args.indexOf("-X") + 1]);
  if (isWrite) {
    world.writes = world.writes ?? [];
    world.writes.push(args.slice());
  }

  if (repo === mirror && world.failLookup && pathArg.includes("/" + world.failLookup + "/")) {
    console.error("gh: Bad Gateway (HTTP 502)");
    process.exit(1);
  }

  const matching = /^repos\/[^/]+\/[^/]+\/git\/matching-refs\/tags\/(.+)$/.exec(pathArg);
  if (matching) {
    const store = repo === mirror ? world.mirrorTags : world.forkTags;
    const prefix = matching[1];
    const body = Object.entries(store ?? {}).filter(([tag]) => tag.startsWith(prefix)).map(([tag, object]) => ({
      ref: "refs/tags/" + tag,
      object,
    }));
    const filter = args.indexOf("--jq");
    const out = filter < 0 ? JSON.stringify(body) : jq(body, args[filter + 1]);
    process.stdout.write(out);
    process.exit(0);
  }

  if (/^repos\/[^/]+\/[^/]+\/git\/ref\/heads\/main$/.test(pathArg)) {
    const method = args.includes("-X") ? args[args.indexOf("-X") + 1] : "GET";
    if (method !== "GET") refuse(1);
    process.stdout.write(JSON.stringify({ object: { sha: world.mirrorMainHead ?? MAIN_HEAD } }));
    process.exit(0);
  }

  if (/^repos\/[^/]+\/[^/]+\/git\/refs\/heads\/main$/.test(pathArg)) {
    if (!args.includes("PATCH")) refuse(1);
    process.stdout.write(JSON.stringify({ ref: "refs/heads/main" }));
    process.exit(0);
  }

  if (/^repos\/[^/]+\/[^/]+\/git\/refs$/.test(pathArg) && args.includes("-f")) {
    const refIdx = args.indexOf("ref");
    const shaIdx = args.indexOf("sha");
    const ref = refIdx >= 0 ? args[refIdx + 1] : "";
    const sha = shaIdx >= 0 ? args[shaIdx + 1] : "";
    if (ref.startsWith("refs/tags/") && repo === mirror) {
      world.mirrorTags = world.mirrorTags ?? {};
      world.mirrorTags[ref.slice("refs/tags/".length)] = { type: "commit", sha };
    }
    process.stdout.write(JSON.stringify({ ref, object: { sha } }));
    process.exit(0);
  }

  if (/^repos\/[^/]+\/[^/]+\/git\/blobs$/.test(pathArg)) {
    process.stdout.write(JSON.stringify({ sha: "blob" + String((world.blobCount = (world.blobCount ?? 0) + 1)) }));
    fs.writeFileSync(process.env.GH_STUB_WORLD, JSON.stringify(world));
    process.exit(0);
  }

  if (/^repos\/[^/]+\/[^/]+\/git\/trees$/.test(pathArg)) {
    process.stdout.write(JSON.stringify({ sha: "tree" + String((world.treeCount = (world.treeCount ?? 0) + 1)) }));
    fs.writeFileSync(process.env.GH_STUB_WORLD, JSON.stringify(world));
    process.exit(0);
  }

  if (/^repos\/[^/]+\/[^/]+\/git\/commits$/.test(pathArg)) {
    const sha = "mirror" + String((world.commitCount = (world.commitCount ?? 0) + 1)).padStart(36, "0");
    world.lastMirrorCommit = sha;
    fs.writeFileSync(process.env.GH_STUB_WORLD, JSON.stringify(world));
    process.stdout.write(JSON.stringify({ sha }));
    process.exit(0);
  }

  const releaseTag = /^repos\/[^/]+\/[^/]+\/releases\/tags\/(.+)$/.exec(pathArg);
  if (releaseTag) {
    const key = releaseTag[1];
    const store = repo === mirror ? world.mirrorReleases : world.forkReleases;
    const body = store?.[key] ?? null;
    if (!body) {
      console.error("gh: Not Found (HTTP 404)");
      process.exit(1);
    }
    const filter = args.indexOf("--jq");
    const out = filter < 0 ? JSON.stringify(body) : jq(body, args[filter + 1]);
    process.stdout.write(out);
    process.exit(0);
  }

  refuse(1);
}

refuse(99);
`.replace("MAIN_HEAD", JSON.stringify(MAIN_HEAD.slice(0, 40)));

type GhLogEntry = {
	args: string[];
	token: string;
	input?: {
		content?: string;
		tree?: { path: string; mode: string; type: string; sha: string }[];
		message?: string;
		parents?: string[];
	};
};
type MirrorWorld = {
	mirrorRepo?: string;
	forkRepo?: string;
	mirrorTags?: Record<string, { type: string; sha: string }>;
	forkTags?: Record<string, { type: string; sha: string }>;
	mirrorMainHead?: string;
	mirrorReleases?: Record<string, { assets: { name: string; digest?: string | null }[] }>;
	forkReleases?: Record<string, { assets: { name: string; digest?: string | null }[] }>;
	mirrorReleaseNames?: Record<string, boolean>;
	releases?: Record<string, boolean>;
	failLookup?: "matching-refs" | "releases";
	writes?: string[][];
};

interface MirrorRun {
	status: number | null;
	stderr: string;
	stdout: string;
	log: GhLogEntry[];
}

function initGitPluginTree(dir: string) {
	spawnSync("git", ["init"], { cwd: dir, encoding: "utf8" });
	spawnSync("git", ["config", "user.email", "t@test"], { cwd: dir });
	spawnSync("git", ["config", "user.name", "t"], { cwd: dir });
	fs.mkdirSync(path.join(dir, "plugins", "language-coach"), { recursive: true });
	fs.writeFileSync(path.join(dir, "plugins", "language-coach", "README.md"), "# Language coach\n\nIntro.\n\n## Install\n");
	fs.writeFileSync(path.join(dir, "plugins", "language-coach", "manifest.json"), JSON.stringify({ version: VERSION }));
	fs.mkdirSync(path.join(dir, "plugins", "language-coach", "dist"), { recursive: true });
	fs.writeFileSync(path.join(dir, "plugins", "language-coach", "dist", "manifest.json"), JSON.stringify({ version: VERSION }));
	fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
	fs.writeFileSync(path.join(dir, ARCHIVE), "zip-bytes");
	spawnSync("git", ["add", "plugins/language-coach"], { cwd: dir });
	spawnSync("git", ["commit", "-m", "plugin"], { cwd: dir });
	fs.writeFileSync(path.join(dir, "plugins", "language-coach", "untracked.txt"), "not published");
}

function runMirror(world: Partial<MirrorWorld>, env: Record<string, string | undefined> = {}): MirrorRun {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mirror-publish-"));
	try {
		initGitPluginTree(dir);
		fs.mkdirSync(path.join(dir, "bin"));
		fs.writeFileSync(path.join(dir, "bin", "gh"), `#!${process.execPath}\n${GH_STUB}`, { mode: 0o755 });
		const worldPath = path.join(dir, "world.json");
		const worldData: MirrorWorld & { manifestVersion?: string; assetDigest?: string; mirrorReleaseNames?: Record<string, boolean> } = {
			mirrorRepo: MIRROR,
			forkRepo: "EngramTools/amosblomqvist-learnharness",
			mirrorTags: {},
			forkTags: {},
			mirrorMainHead: MAIN_HEAD,
			mirrorReleases: {},
			mirrorReleaseNames: {},
			forkReleases: {
				[FORK_TAG]: { assets: [{ name: `language-coach-${VERSION}.zip`, digest: FORK_DIGEST }] },
			},
			manifestVersion: VERSION,
			assetDigest: FORK_DIGEST,
			...world,
		};
		fs.writeFileSync(worldPath, JSON.stringify(worldData));
		const logPath = path.join(dir, "gh.log");
		const procEnv: NodeJS.ProcessEnv = {
			...process.env,
			NODE_ENV: "test",
			PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
			GH_STUB_WORLD: worldPath,
			GH_STUB_LOG: logPath,
			GH_TOKEN: FORK_TOKEN,
			GH_REPO: "EngramTools/amosblomqvist-learnharness",
			GITHUB_SHA: BUILT,
			LANGUAGE_COACH_MIRROR_BLOB_DELAY_MS: "0",
			LANGUAGE_COACH_MIRROR_TOKEN: MIRROR_TOKEN,
			...env,
		};
		const result = spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8", env: procEnv });
		const raw = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
		const log = raw
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as GhLogEntry);
		return { status: result.status, stderr: result.stderr, stdout: result.stdout, log };
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const apiPath = (entry: GhLogEntry) => entry.args[1] ?? "";
const isMirror = (entry: GhLogEntry) => entry.token === MIRROR_TOKEN;
/** `gh api` writes implicitly when given a body or fields, not only with `-X`. */
const isWrite = (entry: GhLogEntry) =>
	entry.args[0] === "release"
		? ["create", "upload"].includes(entry.args[1] ?? "")
		: ["-X", "-f", "--input"].some(flag => entry.args.includes(flag));

test("publish to the mirror creates main update, tag, release and upload with mirror token", () => {
	const run = runMirror({});
	assert.equal(run.status, 0, run.stderr + run.stdout);
	const mirrorCalls = run.log.filter(isMirror);
	assert.ok(mirrorCalls.length > 0, "expected mirror gh calls");
	for (const call of mirrorCalls) assert.equal(call.token, MIRROR_TOKEN);

	const mainUpdate = mirrorCalls.find(
		c => c.args[0] === "api" && apiPath(c).endsWith("/git/refs/heads/main") && c.args.includes("PATCH"),
	);
	const tagCreate = mirrorCalls.find(
		c =>
			c.args[0] === "api"
			&& apiPath(c).endsWith("/git/refs")
			&& c.args.some(a => a === `refs/tags/${TAG}` || a === `ref=refs/tags/${TAG}`),
	);
	const releaseCreate = run.log.find(c => c.args[0] === "release" && c.args[1] === "create" && c.args[2] === TAG);
	const releaseUpload = run.log.find(c => c.args[0] === "release" && c.args[1] === "upload");

	assert.ok(mainUpdate, "expected heads/main update");
	assert.ok(tagCreate, "expected tag ref creation");
	assert.ok(releaseCreate, "expected release create");
	assert.ok(releaseUpload, "expected release upload");
	assert.equal(releaseUpload?.args[3], ARCHIVE);

	const mainIdx = mirrorCalls.indexOf(mainUpdate!);
	const tagIdx = mirrorCalls.indexOf(tagCreate!);
	const createIdx = run.log.indexOf(releaseCreate!);
	const uploadIdx = run.log.indexOf(releaseUpload!);
	assert.ok(mainIdx < tagIdx && tagIdx < createIdx && createIdx < uploadIdx, "write calls out of order");
	assert.equal(releaseCreate?.args.includes("--repo"), true);
	assert.equal(releaseCreate?.args.includes(MIRROR), true);
});

test("mirror tag and release name equal v plus manifest version", () => {
	const run = runMirror({});
	assert.equal(run.status, 0, run.stderr);
	const tagCreate = run.log.find(
		c => c.args[0] === "api" && c.args.some(a => a === `refs/tags/${TAG}` || a === `ref=refs/tags/${TAG}`),
	);
	assert.ok(tagCreate, "tag ref must be refs/tags/v" + VERSION);
	const releaseCreate = run.log.find(c => c.args[0] === "release" && c.args[1] === "create");
	assert.equal(releaseCreate?.args[2], TAG);
});

test("rerun makes no duplicate release when tag and release already exist", () => {
	const run = runMirror({
		mirrorTags: { [TAG]: { type: "commit", sha: "mirrorcommit" + "0".repeat(28) } },
		mirrorReleaseNames: { [TAG]: true },
		mirrorReleases: {
			[TAG]: { assets: [{ name: `language-coach-${VERSION}.zip`, digest: MATCH_DIGEST }] },
		},
	});
	assert.equal(run.status, 0, run.stderr);
	const reads = run.log.filter(entry => !isWrite(entry));
	assert.equal(reads.length, 3, JSON.stringify(run.log, null, 2));
	const readTarget = (entry: GhLogEntry) => [entry.args[0], entry.args[1]];
	const [tagRead, mirrorReleaseRead, forkReleaseRead] = reads;
	assert.ok(tagRead && mirrorReleaseRead && forkReleaseRead);
	assert.deepEqual(readTarget(tagRead), ["api", `repos/${MIRROR}/git/matching-refs/tags/${TAG}`]);
	assert.deepEqual(readTarget(mirrorReleaseRead), ["api", `repos/${MIRROR}/releases/tags/${TAG}`]);
	assert.deepEqual(readTarget(forkReleaseRead), ["api", `repos/EngramTools/amosblomqvist-learnharness/releases/tags/${FORK_TAG}`]);
	assert.equal(
		run.log.some(c => c.args[0] === "release" && (c.args[1] === "create" || c.args[1] === "upload")),
		false,
	);
});

test("the pushed commit mirrors the tracked plugin files on top of mirror main", () => {
	const head = "c".repeat(40);
	const run = runMirror({ mirrorMainHead: head });
	assert.equal(run.status, 0, run.stderr);
	const post = (suffix: string) => run.log.filter(c => apiPath(c) === `repos/${MIRROR}/git/${suffix}` && isWrite(c));

	const blobs = post("blobs").map(c => Buffer.from(c.input?.content ?? "", "base64").toString("utf8"));
	const entries = post("trees")[0]?.input?.tree ?? [];
	assert.deepEqual(entries.map(e => e.path).sort(), ["README.md", "dist/manifest.json", "manifest.json"]);
	for (const entry of entries) assert.deepEqual([entry.mode, entry.type], ["100644", "blob"]);
	const readme = entries.find(e => e.path === "README.md");
	assert.equal(
		blobs[Number(readme?.sha.slice("blob".length)) - 1],
		[
			"# Language coach",
			"",
			"> This repository publishes the catalog releases (tags `v<version>`). The plugin is developed,",
			"> built and tested in [EngramTools/amosblomqvist-learnharness](https://github.com/EngramTools/amosblomqvist-learnharness)",
			"> under `plugins/language-coach`, so the build commands, paths and `language-coach-v<version>`",
			"> tags below refer to that repository. File issues there.",
			"",
			"Intro.",
			"",
			"## Install",
			"",
		].join("\n"),
	);

	const commit = post("commits")[0]?.input;
	assert.deepEqual(commit?.parents, [head]);
	assert.equal(
		commit?.message,
		`Language coach v${VERSION} from EngramTools/amosblomqvist-learnharness@aaaaaaaa (plugins/language-coach)`,
	);
	assert.deepEqual(post("refs/heads/main")[0]?.args.slice(2), ["-X", "PATCH", "-f", `sha=mirror${"1".padStart(36, "0")}`]);
});

for (const failLookup of ["matching-refs", "releases"] as const) {
	test(`a failed mirror ${failLookup} lookup stops the run before any write`, () => {
		const run = runMirror({ failLookup });
		assert.equal(run.status, 1);
		assert.match(run.stderr, /HTTP 502/);
		assert.deepEqual(run.log.filter(isWrite), []);
	});
}

test("digest mismatch fails with both digests on stderr", () => {
	const run = runMirror({
		mirrorTags: { [TAG]: { type: "commit", sha: "mirrorcommit" + "0".repeat(28) } },
		mirrorReleases: {
			[TAG]: { assets: [{ name: `language-coach-${VERSION}.zip`, digest: MIRROR_DIGEST_MISMATCH }] },
		},
	});
	assert.equal(run.status, 1);
	assert.match(run.stderr, new RegExp(FORK_DIGEST));
	assert.match(run.stderr, new RegExp(MIRROR_DIGEST_MISMATCH));
});

test("missing LANGUAGE_COACH_MIRROR_TOKEN fails before any gh call", () => {
	const run = runMirror({}, { LANGUAGE_COACH_MIRROR_TOKEN: "" });
	assert.equal(run.status, 1);
	assert.match(run.stderr, /LANGUAGE_COACH_MIRROR_TOKEN is not set/);
	assert.deepEqual(run.log, []);
});

test("release workflow mirror job calls the publish script with the mirror secret", () => {
	type WorkflowStep = { run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> };
	type WorkflowJob = { needs?: string; permissions?: Record<string, string>; steps?: WorkflowStep[] };
	const workflow = yaml.load(fs.readFileSync(path.join(root, ".github", "workflows", "language-coach-release.yml"), "utf8")) as {
		jobs?: Record<string, WorkflowJob>;
	};
	const mirror = workflow.jobs?.mirror;
	assert.ok(mirror, "mirror job required");
	assert.equal(mirror.needs, "publish");
	assert.deepEqual(mirror.permissions, { contents: "read" });
	const runs = (mirror.steps ?? []).map(step => step.run).filter((run): run is string => typeof run === "string");
	assert.deepEqual(runs, ["node scripts/publish-language-coach-mirror.mjs"]);
	const runStep = mirror.steps?.find(step => step.run === "node scripts/publish-language-coach-mirror.mjs");
	assert.equal(runStep?.env?.LANGUAGE_COACH_MIRROR_TOKEN, "${{ secrets.LANGUAGE_COACH_MIRROR_TOKEN }}");
});

test("language-coach README release section names the catalog mirror and v-tag format", () => {
	const readme = fs.readFileSync(path.join(root, "plugins", "language-coach", "README.md"), "utf8");
	const release = readme.slice(readme.indexOf("## Install from a release zip"));
	assert.match(release, /EngramTools\/learnharness-language-coach/);
	assert.match(release, /v<version>/);
});

test("existing tag and release without the zip resumes with clobber upload", () => {
	const run = runMirror({
		mirrorTags: { [TAG]: { type: "commit", sha: BUILT } },
		mirrorReleaseNames: { [TAG]: true },
		mirrorReleases: { [TAG]: { assets: [] } },
	});
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.log.some(c => c.args[0] === "release" && c.args[1] === "create"), false);
	const upload = run.log.find(c => c.args[0] === "release" && c.args[1] === "upload");
	assert.ok(upload);
	assert.equal(upload.args[2], TAG);
	assert.equal(upload.args[3], ARCHIVE);
	assert.ok(upload.args.includes("--clobber"));
});

test("missing or invalid asset digests cannot establish integrity", () => {
	for (const digest of [undefined, null, "", "null", "sha256:abc", "sha256:" + "g".repeat(64)]) {
		const assets = [{ name: `language-coach-${VERSION}.zip`, digest }];
		const run = runMirror({
			mirrorTags: { [TAG]: { type: "commit", sha: BUILT } },
			mirrorReleases: { [TAG]: { assets } },
			forkReleases: { [FORK_TAG]: { assets } },
		});
		assert.equal(run.status, 1, `digest ${String(digest)}: ${run.stderr}`);
		assert.match(run.stderr, /digest/i);
	}
});
