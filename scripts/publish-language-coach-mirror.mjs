#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const MIRROR_REPO = "EngramTools/learnharness-language-coach";
const PLUGIN_PREFIX = "plugins/language-coach";
const MIRROR_README_NOTE = [
	"> This repository publishes the catalog releases (tags `v<version>`). The plugin is developed,",
	"> built and tested in [EngramTools/amosblomqvist-learnharness](https://github.com/EngramTools/amosblomqvist-learnharness)",
	"> under `plugins/language-coach`, so the build commands, paths and `language-coach-v<version>`",
	"> tags below refer to that repository. File issues there.",
].join("\n");

function fail(message) {
	console.error(message);
	process.exit(1);
}

function runGh(args, token, input) {
	const result = spawnSync("gh", args, {
		encoding: "utf8",
		input: input === undefined ? undefined : JSON.stringify(input),
		env: { ...process.env, GH_TOKEN: token },
		stdio: ["pipe", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		fail(result.stderr || result.stdout || `gh ${args.join(" ")} failed`);
	}
	return (result.stdout ?? "").trim();
}

function tryGh(args, token) {
	const result = spawnSync("gh", args, {
		encoding: "utf8",
		env: { ...process.env, GH_TOKEN: token },
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0) return null;
	return (result.stdout ?? "").trim();
}

function mirrorToken() {
	const token = process.env.LANGUAGE_COACH_MIRROR_TOKEN;
	if (!token) fail("LANGUAGE_COACH_MIRROR_TOKEN is not set");
	return token;
}

function forkToken() {
	return process.env.GH_TOKEN ?? "";
}

function mirrorGh(args, input) {
	return runGh(args, mirrorToken(), input);
}

function exactTagSha(repo, tag, token) {
	return (
		tryGh(
			[
				"api",
				`repos/${repo}/git/matching-refs/tags/${tag}`,
				"--jq",
				`.[] | select(.ref == "refs/tags/${tag}") | .object.sha`,
			],
			token,
		) ?? null
	);
}

function mirrorReadmeContent() {
	const lines = fs.readFileSync(path.join(PLUGIN_PREFIX, "README.md"), "utf8").split("\n");
	const nextBlock = lines.findIndex((line, index) => index > 0 && line.startsWith("#"));
	const insertAt = nextBlock < 0 ? 1 : nextBlock;
	const copy = [...lines];
	copy.splice(insertAt, 0, "", MIRROR_README_NOTE, "");
	return `${copy.join("\n")}\n`;
}

function trackedPluginFiles() {
	const result = spawnSync("git", ["ls-files", PLUGIN_PREFIX], { encoding: "utf8" });
	if (result.status !== 0) fail(result.stderr || "git ls-files failed");
	return result.stdout
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
}

function mirrorPath(repoPath) {
	return repoPath.slice(`${PLUGIN_PREFIX}/`.length);
}

function createBlob(content) {
	return JSON.parse(
		mirrorGh([
			"api",
			`repos/${MIRROR_REPO}/git/blobs`,
			"-f",
			`content=${Buffer.from(content).toString("base64")}`,
			"-f",
			"encoding=base64",
		]),
	).sha;
}

function pushPluginSnapshot(version, builtSha) {
	const parent = JSON.parse(mirrorGh(["api", `repos/${MIRROR_REPO}/git/ref/heads/main`])).object.sha;
	const tree = trackedPluginFiles().map(repoPath => {
		const targetPath = mirrorPath(repoPath);
		const content = targetPath === "README.md" ? mirrorReadmeContent() : fs.readFileSync(repoPath);
		return { path: targetPath, mode: "100644", type: "blob", sha: createBlob(content) };
	});
	const treeSha = JSON.parse(mirrorGh(["api", `repos/${MIRROR_REPO}/git/trees`, "--input", "-"], { tree })).sha;
	const message = `Language coach v${version} from EngramTools/amosblomqvist-learnharness@${builtSha.slice(0, 8)} (${PLUGIN_PREFIX})`;
	const commitSha = JSON.parse(
		mirrorGh(["api", `repos/${MIRROR_REPO}/git/commits`, "--input", "-"], {
			message,
			tree: treeSha,
			parents: [parent],
		}),
	).sha;
	mirrorGh(["api", `repos/${MIRROR_REPO}/git/refs/heads/main`, "-X", "PATCH", "-f", `sha=${commitSha}`]);
	return commitSha;
}

function createTag(tag, commitSha) {
	mirrorGh(["api", `repos/${MIRROR_REPO}/git/refs`, "-f", `ref=refs/tags/${tag}`, "-f", `sha=${commitSha}`]);
}

function assetDigest(repo, releaseTag, assetName, token) {
	return runGh(
		[
			"api",
			`repos/${repo}/releases/tags/${releaseTag}`,
			"--jq",
			`.assets[] | select(.name == "${assetName}") | .digest`,
		],
		token,
	);
}

function tryRelease(repo, releaseTag, token) {
	const release = tryGh(["api", `repos/${repo}/releases/tags/${releaseTag}`], token);
	return release === null ? null : JSON.parse(release);
}

function main() {
	const token = mirrorToken();
	const builtSha = process.env.GITHUB_SHA;
	if (!builtSha) fail("GITHUB_SHA is required");
	const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_PREFIX, "dist", "manifest.json"), "utf8"));
	const version = manifest.version;
	const tag = `v${version}`;
	const forkTag = `language-coach-v${version}`;
	const archive = `dist/language-coach-${version}.zip`;
	const assetName = `language-coach-${version}.zip`;
	if (!fs.existsSync(archive)) fail(`Missing archive ${archive}`);

	const tagPresent = exactTagSha(MIRROR_REPO, tag, token);
	let mirrorCommit = tagPresent;
	if (!tagPresent) {
		mirrorCommit = pushPluginSnapshot(version, builtSha);
		createTag(tag, mirrorCommit);
	}

	const release = tryRelease(MIRROR_REPO, tag, token);
	let mirrorDigest = release?.assets.find(asset => asset.name === assetName)?.digest;
	if (!release) {
		const target = mirrorCommit ?? fail("Release tag missing without a mirror commit");
		mirrorGh([
			"release",
			"create",
			tag,
			"--repo",
			MIRROR_REPO,
			"--target",
			target,
			"--title",
			`Language coach ${version}`,
			"--notes",
			`Prebuilt language-coach plugin for the LearnHarness community catalog (tag ${tag}). See README.md for installation.`,
		]);
	}
	if (!release?.assets.some(asset => asset.name === assetName)) {
		mirrorGh(["release", "upload", tag, archive, "--repo", MIRROR_REPO, "--clobber"]);
		mirrorDigest = assetDigest(MIRROR_REPO, tag, assetName, token);
	}

	const forkDigest = assetDigest(process.env.GH_REPO ?? "", forkTag, assetName, forkToken());
	if (!/^sha256:[a-fA-F0-9]{64}$/.test(mirrorDigest ?? "")
		|| !/^sha256:[a-fA-F0-9]{64}$/.test(forkDigest)
		|| mirrorDigest !== forkDigest) {
		fail(`Mirror asset digest ${mirrorDigest} does not match fork digest ${forkDigest}`);
	}
}

main();