/** Deterministic ZIP32 stored archive. UTF-8 names, fixed DOS timestamp, no platform zip tool. */
import { crc32 } from "node:zlib";

/** Largest value a ZIP32 offset or size field can hold. */
const ZIP32_LIMIT = 0xffffffff;
/** Size of a local file header: signature, fields, name length and extra length. */
const LOCAL_HEADER_SIZE = 30;

export function createStoredZip(entries, { limit = ZIP32_LIMIT } = {}) {
	// The limit only ever tightens the format; a caller cannot widen the 32-bit fields.
	const max = Math.min(limit, ZIP32_LIMIT);
	if (entries.length > 65535) throw Error("Too many ZIP entries");
	const local = [], central = [], names = new Set();
	let offset = 0;
	for (const { name, data } of entries) {
		if (name.includes("\\") || name.split("/").some(part => !part || part === "." || part === "..") || names.has(name)) throw Error(`Invalid ZIP path: ${name}`);
		names.add(name);
		const filename = Buffer.from(name), bytes = Buffer.from(data);
		if (filename.length > 65535 || bytes.length >= max) throw Error("ZIP32 limit exceeded");
		// The entry must still fit: the central directory records this entry's offset.
		if (offset + LOCAL_HEADER_SIZE + filename.length + bytes.length > max) throw Error("ZIP32 limit exceeded");
		const checksum = crc32(bytes);
		const header = Buffer.alloc(LOCAL_HEADER_SIZE);
		header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
		header.writeUInt16LE(33, 12);
		header.writeUInt32LE(checksum, 14); header.writeUInt32LE(bytes.length, 18); header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(filename.length, 26);
		local.push(header, filename, bytes);
		const record = Buffer.alloc(46);
		record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(0x314, 4); record.writeUInt16LE(20, 6); record.writeUInt16LE(0x800, 8); record.writeUInt16LE(33, 14);
		record.writeUInt32LE(checksum, 16); record.writeUInt32LE(bytes.length, 20); record.writeUInt32LE(bytes.length, 24); record.writeUInt16LE(filename.length, 28);
		record.writeUInt32LE(0o100644 * 65536, 38); record.writeUInt32LE(offset, 42);
		central.push(record, filename);
		offset += LOCAL_HEADER_SIZE + filename.length + bytes.length;
	}
	const directory = Buffer.concat(central), end = Buffer.alloc(22);
	if (offset + directory.length > max) throw Error("ZIP32 limit exceeded");
	end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
	return Buffer.concat([...local, directory, end]);
}
