/**
 * What every chat-export upload does in the browser, whichever app the export came from: pull one file out
 * of the export's ZIP (or take the file as given), and cut a list into batches that each fit one request.
 * A source's own reader (claudeExport.ts for Claude.ai) checks the format and sends the batches to its
 * route.
 */
import { unzipSync, strFromU8 } from "fflate";
import { UnsupportedSourceError } from "./sourceSchema";

/** The most one file may hold once unzipped, so a small ZIP cannot expand past a tab's memory. */
export const MAX_EXPORT_FILE_BYTES = 256 * 1024 * 1024;

const isZip = (b: Uint8Array) => b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/** The text of `name` from an export's ZIP, or of the upload itself when it is not a ZIP. `source`
 *  names the app in the error a person sees. */
export function exportFileText(bytes: Uint8Array, name: string, source: string): string {
	if (!isZip(bytes)) return strFromU8(bytes);
	let files: Record<string, Uint8Array>;
	let tooBig = false;
	try {
		files = unzipSync(bytes, {
			filter: (f) => {
				if (f.name !== name && !f.name.endsWith(`/${name}`)) return false;
				if (f.originalSize > MAX_EXPORT_FILE_BYTES) tooBig = true;
				return !tooBig;
			},
		});
	} catch {
		throw new UnsupportedSourceError(`not a ${source} export: the ZIP could not be read`);
	}
	if (tooBig) throw new UnsupportedSourceError(`the export's ${name} is too large to read in a browser tab`);
	const found = Object.values(files)[0];
	if (!found) throw new UnsupportedSourceError(`not a ${source} export: the ZIP holds no ${name}`);
	return strFromU8(found);
}

/**
 * Cuts `items` into batches whose JSON fits in `maxBytes`, in order. An item too large to fit on its own
 * is returned in `tooLarge` rather than sent.
 */
export function batchForUpload<T>(items: T[], maxBytes: number): { batches: T[][]; tooLarge: T[] } {
	const encoder = new TextEncoder();
	const batches: T[][] = [];
	const tooLarge: T[] = [];
	let current: T[] = [];
	// "[]" plus a comma between entries.
	let size = 2;
	for (const item of items) {
		const bytes = encoder.encode(JSON.stringify(item)).length;
		if (bytes + 2 > maxBytes) {
			tooLarge.push(item);
			continue;
		}
		if (current.length && size + 1 + bytes > maxBytes) {
			batches.push(current);
			current = [];
			size = 2;
		}
		size += (current.length ? 1 : 0) + bytes;
		current.push(item);
	}
	if (current.length) batches.push(current);
	return { batches, tooLarge };
}
