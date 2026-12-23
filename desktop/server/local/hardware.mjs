// What this computer can run, worked out before anything is downloaded.
import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { totalmem } from "node:os";
import { promisify } from "node:util";
import { ENGINE, MODELS } from "./catalogue.mjs";

const GB = 1e9;
/** Below this, a card's memory is a slice lent to the screen, and models run on the processor instead. */
const SMALLEST_CARD = 6 * GB;
/** Left free on the disk after everything is in place. */
const SPARE_DISK = 2 * GB;

const run = async (file, args) => (await promisify(execFile)(file, args, { timeout: 4_000, windowsHide: true, maxBuffer: 1e6 })).stdout;
const largest = (numbers) => Math.max(0, ...numbers.filter(Number.isFinite));

/** Memory of the largest graphics card, in bytes, or 0. Each system keeps the number somewhere else. */
async function cardMemory(platform) {
	const nvidia = run("nvidia-smi", ["--query-gpu=memory.total", "--format=csv,noheader,nounits"]).then((text) => largest(text.split("\n").map((line) => parseInt(line) * 1048576)));
	const others = {
		async win32() {
			const key = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}";
			const text = await run("reg", ["query", key, "/s", "/v", "HardwareInformation.qwMemorySize"]);
			return largest([...text.matchAll(/REG_QWORD\s+0x([0-9a-f]+)/gi)].map(([, hex]) => parseInt(hex, 16)));
		},
		async linux() {
			const cards = (await readdir("/sys/class/drm")).filter((name) => /^card\d+$/.test(name));
			const sizes = await Promise.all(cards.map((card) => readFile(`/sys/class/drm/${card}/device/mem_info_vram_total`, "utf8").then(Number, () => 0)));
			return largest(sizes);
		},
	}[platform];
	return largest(await Promise.all([nvidia.catch(() => 0), others ? others().catch(() => 0) : 0]));
}

/** @returns {Promise<{ system: string; memory: number; graphics: "apple" | "card" | "none"; card: number }>} */
export async function readHardware() {
	const system = `${process.platform}-${process.arch}`;
	const card = process.platform === "darwin" ? 0 : await cardMemory(process.platform);
	return { system, memory: totalmem(), graphics: system === "darwin-arm64" ? "apple" : card >= SMALLEST_CARD ? "card" : "none", card };
}

/** Whether a model runs beside the person's other programs, and whether that would be quick. */
function judge(model, { memory, graphics, card }) {
	const onCard = graphics === "card" && model.memory <= card * 0.9;
	// 8 GB computers report a little under 8, so shares are compared and not whole sizes.
	const fits = onCard || model.memory <= memory * 0.65;
	// Measured with the 2B model on four slow cores: 9 words' worth a second. Reading twice as much halves it.
	const speed = onCard || graphics === "apple" ? (model.reads > 5e9 ? "steady" : "fast") : model.reads > 5e9 ? "verySlow" : model.reads > 2e9 ? "slow" : "steady";
	return { fits, speed };
}

/** The smallest memory each model is suggested for. A model that fits is still offered below it. */
const SUGGEST_FROM = { "qwen3.5-2b": 5.5, "qwen3.5-4b": 11.5, "inkling-2-mini": 23, "muse-glimmer-1.5-30b": 30 };

/**
 * The models worth offering here, and the one to suggest. `freeDisk` is what the disk has left; `here` says
 * what is already downloaded, in bytes for each model.
 */
export function suggest(hardware, freeDisk, here = { engine: false, models: {} }, catalogue = { engine: ENGINE, models: MODELS }) {
	const engine = catalogue.engine.archives[hardware.system];
	if (!engine) return { suggested: null, reason: "system", choices: [] };
	const engineDownload = here.engine ? 0 : engine.bytes;
	const engineDisk = here.engine ? 0 : engine.unpacked;
	const all = catalogue.models.map((model) => {
		const rest = model.bytes - (here.models[model.id] ?? 0);
		const download = rest + engineDownload;
		const disk = rest + engineDisk;
		const { fits, speed } = judge(model, hardware);
		// The engine's archive is on the disk too until it is unpacked.
		const space = disk + engineDownload + SPARE_DISK;
		return { id: model.id, name: model.name, maker: model.maker, page: model.page, quality: model.quality, download, disk, fits, speed, space, room: space <= freeDisk };
	});
	const choices = all.filter((choice) => choice.fits);
	const wanted = choices.filter((choice) => {
		const memory = Math.max(hardware.memory, hardware.graphics === "card" ? hardware.card * 1.5 : 0) / GB;
		return memory >= SUGGEST_FROM[choice.id] && choice.speed !== "verySlow";
	});
	const suggested = wanted.findLast((choice) => choice.room) ?? null;
	const reason = suggested ? null : wanted.length ? "disk" : "memory";
	return { suggested: suggested?.id ?? null, reason, choices: choices.map(({ fits: _fits, ...choice }) => choice) };
}
