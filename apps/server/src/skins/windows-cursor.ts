import { crc32, deflateSync } from "node:zlib";
import { SKIN_LIMITS } from "@bilibili-notify/contract";
import { readImageSize, sniffImageFormat } from "@bilibili-notify/internal";

function pngChunk(kind: string, payload: Buffer) {
	const chunk = Buffer.alloc(12 + payload.length);
	chunk.writeUInt32BE(payload.length);
	chunk.write(kind, 4);
	payload.copy(chunk, 8);
	chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
	return chunk;
}

/** PNG with 8-bit RGBA scanlines, each prefixed by a zero filter byte. */
function pngFromRows(width: number, height: number, rows: Buffer) {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width);
	header.writeUInt32BE(height, 4);
	header.set([8, 6], 8);
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		pngChunk("IHDR", header),
		pngChunk("IDAT", deflateSync(rows)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function pngFromDib(dib: Buffer, width: number, height: number) {
	// BITMAPINFOHEADER counts the colour bitmap and its monochrome mask in the height.
	if (
		dib.length < 40 ||
		dib.readUInt32LE() !== 40 ||
		dib.readInt32LE(4) !== width ||
		dib.readInt32LE(8) !== height * 2 ||
		dib.readUInt16LE(12) !== 1 ||
		dib.readUInt32LE(16) !== 0
	)
		return;
	const bits = dib.readUInt16LE(14);
	if (![1, 4, 8, 24, 32].includes(bits)) return;
	const palette = dib.readUInt32LE(32) || (bits <= 8 ? 1 << bits : 0);
	if (palette > 256) return;
	const start = 40 + palette * 4;
	const stride = Math.ceil((width * bits) / 32) * 4;
	const mask = start + height * stride;
	const maskStride = Math.ceil(width / 32) * 4;
	if (mask > dib.length) return;

	// Older 32-bit cursors leave the reserved byte zero on every pixel.
	// If any real alpha exists it takes precedence over the legacy 1-bit mask.
	let alpha = false;
	if (bits === 32) {
		for (let p = start + 3; p < mask; p += 4) {
			if (dib[p]) {
				alpha = true;
				break;
			}
		}
	}
	if (!alpha && mask + height * maskStride > dib.length) return;
	const rows = Buffer.alloc(height * (1 + width * 4));
	for (let row = 0; row < height; row++) {
		const y = height - row - 1;
		let dst = row * (1 + width * 4) + 1;
		for (let x = 0; x < width; x++, dst += 4) {
			const bit = x * bits;
			let src = start + y * stride + (bit >> 3);
			if (bits <= 8) {
				const index = (dib.readUInt8(src) >> (8 - bits - (bit % 8))) & ((1 << bits) - 1);
				if (index >= palette) return;
				src = 40 + index * 4;
			}
			rows[dst] = dib.readUInt8(src + 2);
			rows[dst + 1] = dib.readUInt8(src + 1);
			rows[dst + 2] = dib.readUInt8(src);
			if (alpha) rows[dst + 3] = dib.readUInt8(src + 3);
			else {
				const hidden = dib.readUInt8(mask + y * maskStride + (x >> 3)) & (0x80 >> (x % 8));
				rows[dst + 3] = hidden ? 0 : 255;
			}
		}
	}
	return pngFromRows(width, height, rows);
}

// RIFF sizes exclude the pad byte on odd-length chunks. Only read the two known levels.
function chunks(list: Buffer) {
	const parts: { tag: string; data: Buffer }[] = [];
	for (let pos = 4; pos < list.length;) {
		if (pos + 8 > list.length || parts.length >= 4096) return;
		const size = list.readUInt32LE(pos + 4);
		const end = pos + 8 + size;
		if (end + (size % 2) > list.length) return;
		parts.push({ tag: list.toString("latin1", pos, pos + 4), data: list.subarray(pos + 8, end) });
		pos = end + (size % 2);
	}
	return parts;
}

function firstFrame(ani: Buffer) {
	if (
		ani.length < 12 ||
		ani.toString("latin1", 0, 4) !== "RIFF" ||
		ani.readUInt32LE(4) !== ani.length - 8 ||
		ani.toString("latin1", 8, 12) !== "ACON"
	)
		return;
	const parts = chunks(ani.subarray(8));
	const header = parts?.find((p) => p.tag === "anih")?.data;
	const frames = parts?.find(
		(p) => p.tag === "LIST" && p.data.toString("latin1", 0, 4) === "fram",
	)?.data;
	const sequence = parts?.find((p) => p.tag === "seq ")?.data;
	if (!header || header.length < 36 || ![32, 36].includes(header.readUInt32LE()) || !frames) return;
	const flags = header.readUInt32LE(32);
	const steps = header.readUInt32LE(8);
	if (
		!(flags & 1) ||
		!steps ||
		(flags & 2 && !sequence) ||
		(sequence && sequence.length !== steps * 4)
	)
		return;
	const icons = chunks(frames)?.filter((p) => p.tag === "icon");
	if (!icons || icons.length !== header.readUInt32LE(4)) return;
	return icons[sequence?.readUInt32LE() ?? 0]?.data;
}

/** Decode only the displayed frame. The skin store never serves raw Windows files. */
export function readWindowsCursor(input: Buffer, format: "cur" | "ani") {
	const cur = format === "ani" ? firstFrame(input) : input;
	if (!cur || cur.length < 22 || cur.readUInt16LE() !== 0) return;
	// An ANI may contain ICO frames. They have no hotspot, so use the editor's PNG default.
	const icon = format === "ani" && cur.readUInt16LE(2) === 1;
	if (!icon && cur.readUInt16LE(2) !== 2) return;
	const count = cur.readUInt16LE(4);
	const end = 6 + count * 16;
	if (!count || end > cur.length) return;
	// Pick by directory metadata before doing any pixel work. Each size has its own hotspot.
	let best:
		| { width: number; height: number; x: number; y: number; data: Buffer; distance: number }
		| undefined;
	for (let pos = 6; pos < end; pos += 16) {
		const width = cur[pos] || 256;
		const height = cur[pos + 1] || 256;
		const x = icon ? 0 : cur.readUInt16LE(pos + 4);
		const y = icon ? 0 : cur.readUInt16LE(pos + 6);
		const length = cur.readUInt32LE(pos + 8);
		const offset = cur.readUInt32LE(pos + 12);
		if (
			Math.max(width, height) > SKIN_LIMITS.cursorSize ||
			x >= width ||
			y >= height ||
			offset < end ||
			!length ||
			offset + length > cur.length
		)
			continue;
		const distance = Math.abs(width - 32) + Math.abs(height - 32);
		if (!best || distance < best.distance)
			best = { width, height, x, y, data: cur.subarray(offset, offset + length), distance };
	}
	if (!best) return;
	const { width, height, x, y, data } = best;
	if (sniffImageFormat(data) === "png") {
		const size = readImageSize(data);
		if (
			size?.width !== width ||
			size.height !== height ||
			data.length < 57 ||
			data.toString("latin1", data.length - 8, data.length - 4) !== "IEND"
		)
			return;
		return { png: data, hotspot: { x, y } };
	}
	const png = pngFromDib(data, width, height);
	if (png) return { png, hotspot: { x, y } };
}
