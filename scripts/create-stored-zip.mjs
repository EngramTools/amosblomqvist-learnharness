/** Deterministic ZIP32 stored archive. UTF-8 names, fixed DOS timestamp, no platform zip tool. */
import { crc32 } from "node:zlib";

/** Largest value a ZIP32 offset or size field can hold. */
const ZIP32_LIMIT = 0xffffffff;
/** Largest value a ZIP32 entry count or name length field can hold. */
const FIELD_LIMIT = 65535;
/** Size of a local file header: signature, fields, name length and extra length. */
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_RECORD_SIZE = 46;
const END_RECORD_SIZE = 22;
const UTF8_NAMES = 0x800;
/** 1980-01-01, 00:00:00. */
const DOS_DATE = 33;
/** A regular file, mode 0644, in the high half of the external attributes. */
const REGULAR_FILE_ATTRIBUTES = 0o100644 * 65536;
const UNSAFE_SEGMENTS = new Set(["", ".", ".."]);

function checkName(name, seen) {
	const reused = name.includes("\\") || seen.has(name);
	if (reused || name.split("/").some(part => UNSAFE_SEGMENTS.has(part))) throw Error(`Invalid ZIP path: ${name}`);
	seen.add(name);
}

/** The entry's bytes plus the local header and name, which must all fit below `max`. */
function checkEntryFits(filename, bytes, offset, max) {
	if (filename.length > FIELD_LIMIT || bytes.length >= max) throw Error("ZIP32 limit exceeded");
	// The central directory records this entry's offset, so the entry must still fit.
	if (offset + LOCAL_HEADER_SIZE + filename.length + bytes.length > max) throw Error("ZIP32 limit exceeded");
}

function localHeader({ checksum, size, nameLength }) {
	const header = Buffer.alloc(LOCAL_HEADER_SIZE);
	header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(UTF8_NAMES, 6);
	header.writeUInt16LE(DOS_DATE, 12);
	header.writeUInt32LE(checksum, 14); header.writeUInt32LE(size, 18); header.writeUInt32LE(size, 22); header.writeUInt16LE(nameLength, 26);
	return header;
}

function centralRecord({ checksum, size, nameLength }, offset) {
	const record = Buffer.alloc(CENTRAL_RECORD_SIZE);
	record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(0x314, 4); record.writeUInt16LE(20, 6); record.writeUInt16LE(UTF8_NAMES, 8); record.writeUInt16LE(DOS_DATE, 14);
	record.writeUInt32LE(checksum, 16); record.writeUInt32LE(size, 20); record.writeUInt32LE(size, 24); record.writeUInt16LE(nameLength, 28);
	record.writeUInt32LE(REGULAR_FILE_ATTRIBUTES, 38); record.writeUInt32LE(offset, 42);
	return record;
}

function endRecord(count, directorySize, directoryOffset) {
	const end = Buffer.alloc(END_RECORD_SIZE);
	end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
	end.writeUInt32LE(directorySize, 12); end.writeUInt32LE(directoryOffset, 16);
	return end;
}

export function createStoredZip(entries, { limit = ZIP32_LIMIT } = {}) {
	// The limit only ever tightens the format; a caller cannot widen the 32-bit fields.
	const max = Math.min(limit, ZIP32_LIMIT);
	if (entries.length > FIELD_LIMIT) throw Error("Too many ZIP entries");
	const local = [], central = [], seen = new Set();
	let offset = 0;
	for (const { name, data } of entries) {
		checkName(name, seen);
		const filename = Buffer.from(name), bytes = Buffer.from(data);
		checkEntryFits(filename, bytes, offset, max);
		const fields = { checksum: crc32(bytes), size: bytes.length, nameLength: filename.length };
		local.push(localHeader(fields), filename, bytes);
		central.push(centralRecord(fields, offset), filename);
		offset += LOCAL_HEADER_SIZE + filename.length + bytes.length;
	}
	const directory = Buffer.concat(central);
	if (offset + directory.length > max) throw Error("ZIP32 limit exceeded");
	return Buffer.concat([...local, directory, endRecord(entries.length, directory.length, offset)]);
}
