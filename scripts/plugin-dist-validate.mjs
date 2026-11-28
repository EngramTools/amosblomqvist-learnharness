/** Admission and manifest checks shared by local install and release packaging. */
import fs from "node:fs";
import path from "node:path";

const NUMERIC_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PLUGIN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ENTRY_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const NON_DISTRIBUTABLE = /^(?:\.env(?:\..*)?|auth\.json|.*-credentials\.json.*)$/;
const MANIFEST_ENTRIES = [["main", ".js"], ["backend", ".cjs"], ["styles", ".css"]];

export function directoryRoot(input) {
	const absolute = path.resolve(input);
	const stat = fs.lstatSync(absolute);
	if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error(`Refusing non-directory or symlink root: ${absolute}`);
	return fs.realpathSync(absolute);
}

/** Whether a relative path leaves the directory it was taken from. */
function escapes(relative) {
	if (path.isAbsolute(relative)) return true;
	return relative === ".." || relative.startsWith(".." + path.sep);
}

export function inside(parent, child) {
	return !escapes(path.relative(parent, child));
}

function relativeInside(root, filename) {
	const relative = path.relative(root, filename);
	if (escapes(relative)) throw Error(`Refusing path outside root: ${filename}`);
	return relative;
}

function checkKind(stat, current, directory) {
	if (stat.isSymbolicLink()) throw Error(`Refusing symlink: ${current}`);
	const label = directory ? "directory" : "file";
	if (!{ directory: stat.isDirectory(), file: stat.isFile() }[label]) throw Error(`Refusing non-${label}: ${current}`);
}

export function admit(root, filename, kind, optional = false) {
	const relative = relativeInside(root, filename);
	let current = root;
	const parts = relative ? ["", ...relative.split(path.sep)] : [""];
	for (const [index, part] of parts.entries()) {
		current = path.join(current, part);
		const stat = fs.lstatSync(current, { throwIfNoEntry: false });
		if (!stat && optional) return false;
		if (!stat) throw Error(`Missing package path: ${current}`);
		checkKind(stat, current, index < parts.length - 1 || kind === "directory");
	}
	return true;
}

function checkDistributable(name, filename, stat) {
	if (stat.isSymbolicLink()) throw Error(`Refusing package symlink: ${filename}`);
	if (["data", "node_modules", ".git"].includes(name) || NON_DISTRIBUTABLE.test(name)) throw Error(`Refusing non-distributable package entry: ${filename}`);
}

export function packageFiles(root, directory) {
	admit(root, directory, "directory");
	return fs.readdirSync(directory).sort().flatMap(name => {
		const filename = path.join(directory, name);
		const stat = fs.lstatSync(filename);
		checkDistributable(name, filename, stat);
		if (stat.isDirectory()) return packageFiles(root, filename);
		admit(root, filename, "file");
		return [filename];
	});
}

/** A declared manifest entry must be a bare file name with the extension its key requires. */
function requireEntryName(value, key, extension) {
	const named = typeof value[key] === "string" && ENTRY_NAME.test(value[key]);
	if (!named || !value[key].endsWith(extension)) throw Error(`Manifest ${key} must name a root ${extension} file`);
}

const isText = value => typeof value === "string";
const isVersion = value => isText(value) && NUMERIC_VERSION.test(value);
const optionalText = value => value === undefined || isText(value);
/** Manifest fields in the order they are checked, each with the error a violation raises. */
const FIELD_RULES = [
	["id", value => isText(value) && PLUGIN_ID.test(value), "Invalid plugin manifest id"],
	["apiVersion", value => value === 1, "Expected plugin apiVersion 1"],
	["name", value => isText(value) && value.trim() !== "", "Manifest name is required"],
	["version", isVersion, "Manifest version must be a numeric x.y.z version"],
	["minAppVersion", isVersion, "Manifest minAppVersion must be a numeric x.y.z version"],
	["description", optionalText, "Manifest description must be a string"],
	["author", optionalText, "Manifest author must be a string"],
];

function requireValidFields(value) {
	for (const [key, valid, message] of FIELD_RULES) if (!valid(value[key])) throw Error(message);
}

function requireEntryPoints(value) {
	if (!value.main && !value.backend) throw Error("A plugin needs a main or backend entry");
	if (value.styles && !value.main) throw Error("styles requires a frontend main entry");
}

/** Validate manifest.json and referenced entry files under dist. */
export function validateBuiltManifest(root, dist) {
	const filename = path.join(dist, "manifest.json");
	admit(root, filename, "file");
	const value = JSON.parse(fs.readFileSync(filename, "utf8"));
	if (Object.prototype.toString.call(value) !== "[object Object]") throw Error("Invalid plugin manifest");
	requireValidFields(value);
	for (const [key, extension] of MANIFEST_ENTRIES.filter(([key]) => value[key] !== undefined)) {
		requireEntryName(value, key, extension);
		admit(root, path.join(dist, value[key]), "file");
	}
	requireEntryPoints(value);
	return value;
}

export function validateBuiltPackage(projectRoot, distDirectory = path.join(projectRoot, "dist")) {
	const root = directoryRoot(projectRoot);
	const dist = path.join(root, path.relative(root, path.resolve(distDirectory)));
	admit(root, dist, "directory");
	const manifest = validateBuiltManifest(root, dist);
	const files = packageFiles(root, dist);
	return { root, dist, manifest, files };
}

export function targetDist(root, plugin) {
	admit(root, plugin, "directory", true);
	const dist = path.join(plugin, "dist");
	const exists = admit(root, dist, "directory", true);
	if (fs.lstatSync(path.join(dist, "data"), { throwIfNoEntry: false })) throw Error(`Refusing misplaced dist/data: ${dist}`);
	return exists;
}
