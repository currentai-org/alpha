// The models on this computer: what fits, downloading one, getting it ready, using it, removing it.
// main.mjs hands this to the app, whose model page (web/src/routes/chat/setup) shows it.
import { execFile } from "node:child_process";
import { mkdir, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ENGINE, MODELS, modelById, modelFile } from "./catalogue.mjs";
import { discard, download, downloaded, DownloadError, sizeOf } from "./download.mjs";
import { createEngine, EngineError, serveModel } from "./engine.mjs";
import { readHardware, suggest } from "./hardware.mjs";

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** Windows' virus scanner can hold a new file for a moment, which makes a rename or a delete fail once. */
async function patiently(action) {
	for (let tries = 1; ; tries++) {
		try {
			return await action();
		} catch (err) {
			if (tries === 20 || !["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(err.code)) throw err;
			await pause(250);
		}
	}
}

/** Unpack with the system's own tar. Windows has one that Git's, which may come first, would hide. */
async function unpack(archive, into) {
	const tar = process.platform === "win32" ? join(process.env.SYSTEMROOT ?? "C:\\Windows", "System32", "tar.exe") : "tar";
	await rm(into, { recursive: true, force: true });
	await mkdir(into, { recursive: true, mode: 0o700 });
	await promisify(execFile)(tar, ["-xzf", archive, "-C", into], { windowsHide: true });
}

/**
 * @typedef {{ model: string; phase: "engine" | "unpacking" | "model" | "preparing" | "ready" | "stopped" | "failed";
 *   done: number; total: number; problem?: "network" | "disk" | "damaged" | "memory" | "engine" }} Job
 */
export function createLocalModels({ dataDir, hardware, log = () => {}, fetch, catalogue = { engine: ENGINE, models: MODELS }, makeEngine = createEngine }) {
	const root = join(dataDir, "local");
	const folders = {
		engine: join(root, "engine", catalogue.engine.version),
		models: join(root, "models"),
		store: join(root, "store"),
		cache: join(root, "cache"),
		home: join(root, "home"),
	};
	const looked = hardware ? Promise.resolve(hardware) : readHardware();
	const file = (model) => join(folders.models, modelFile(model));
	let engine = null;
	/** @type {Job | null} */
	let job = null;
	let control = null;
	let working = Promise.resolve();

	const archiveHere = async () => catalogue.engine.archives[(await looked).system];
	const archiveFile = (archive) => join(root, archive.file);
	// The folder gets this name only after its archive was checked and unpacked whole.
	const engineHere = () => stat(join(folders.engine, "bin")).then(() => true, () => false);
	/** How much of each model is on the disk, in bytes. */
	async function bytesHere() {
		return Object.fromEntries(await Promise.all(catalogue.models.map(async (model) => [model.id, await downloaded(file(model))])));
	}
	/** The models that are here whole: only a checked file has its final name. */
	async function modelsHere() {
		const sizes = await Promise.all(catalogue.models.map((model) => sizeOf(file(model))));
		return catalogue.models.filter((model, i) => sizes[i] === model.bytes);
	}
	async function theEngine() {
		return (engine ??= makeEngine({ folders, build: (await archiveHere()).build, log }));
	}

	async function getEngine(signal, step) {
		if (await engineHere()) return;
		const archive = await archiveHere();
		step("engine", archive.bytes, await downloaded(archiveFile(archive)));
		await download({ url: catalogue.engine.from + archive.file, file: archiveFile(archive), bytes: archive.bytes, sha256: archive.sha256, signal, fetch, onProgress: (n) => (job.done = n) });
		step("unpacking", 0);
		const fresh = `${folders.engine}.new`;
		await unpack(archiveFile(archive), fresh).catch((err) => {
			throw new DownloadError("disk", err);
		});
		signal.throwIfAborted();
		await patiently(() => rename(fresh, folders.engine));
		await discard(archiveFile(archive));
		// Older versions are of no use once this one is here.
		for (const name of await readdir(join(root, "engine"))) {
			if (name !== catalogue.engine.version) await rm(join(root, "engine", name), { recursive: true, force: true }).catch(() => {});
		}
	}

	async function work(model, signal) {
		const step = (phase, total, done = 0) => Object.assign(job, { phase, total, done });
		await mkdir(folders.models, { recursive: true, mode: 0o700 });
		await getEngine(signal, step);
		step("model", model.bytes, await downloaded(file(model)));
		await download({ url: model.url, file: file(model), bytes: model.bytes, sha256: model.sha256, signal, fetch, onProgress: (n) => (job.done = n) });
		step("preparing", 1);
		// A computer with room for one model may not have it for two.
		const running = await theEngine();
		await running.stop();
		await running.load(model, (fraction) => (job.done = fraction));
		signal.throwIfAborted();
		job.phase = "ready";
	}

	/** What a stop or a quit left half done, so it can be offered again. */
	function leftOver(bytes, installed) {
		const model = catalogue.models.find((one) => bytes[one.id] > 0 && !installed.includes(one));
		return model ? { model: model.id, phase: "stopped", done: bytes[model.id], total: model.bytes } : null;
	}

	async function freeDisk() {
		await mkdir(root, { recursive: true, mode: 0o700 });
		const { bavail, bsize } = await statfs(root);
		return bavail * bsize;
	}

	async function status() {
		const machine = await looked;
		const [disk, hasEngine, bytes, installed] = await Promise.all([freeDisk(), engineHere(), bytesHere(), modelsHere()]);
		return {
			memory: machine.memory,
			graphics: machine.graphics,
			freeDisk: disk,
			...suggest(machine, disk, { engine: hasEngine, models: bytes }, catalogue),
			installed: installed.map(({ id, name, bytes }) => ({ id, name, bytes })),
			job: job ?? leftOver(bytes, installed),
		};
	}

	/** Start or carry on. Returns why it did not, or null; the rest is followed through `status`. */
	async function start(id) {
		const model = catalogue.models.find((m) => m.id === id);
		const offer = (await status()).choices.find((choice) => choice.id === id);
		if (!model || !offer) return "memory";
		if (control) return null;
		if (!offer.room) return "disk";
		const mine = (control = new AbortController());
		job = { model: id, phase: "engine", done: 0, total: 0 };
		working = work(model, mine.signal)
			.catch(async (err) => {
				const problem = err instanceof DownloadError || err instanceof EngineError ? err.problem : "engine";
				if (!mine.signal.aborted) log(`[local] ${err.stack ?? err}`);
				job = mine.signal.aborted ? { ...job, phase: "stopped" } : { ...job, phase: "failed", problem };
			})
			.finally(() => (control = null));
		return null;
	}

	/** Stop. What has been downloaded stays, and `start` carries on from it. */
	async function cancel() {
		control?.abort(new Error("stopped by the person"));
		if (job?.phase === "preparing") await engine?.stop();
		await working;
		if (job?.phase === "ready" || job?.phase === "failed") job = null;
	}

	/** Delete a model, finished or not. With the last one goes the engine and all it kept. */
	async function remove(id) {
		const model = catalogue.models.find((m) => m.id === id);
		if (!model) return;
		if (job?.model === id) await cancel();
		await engine?.stop();
		await patiently(() => discard(file(model)));
		if (job?.model === id) job = null;
		const left = Object.values(await bytesHere()).some((bytes) => bytes > 0);
		if (!left && !control) await patiently(() => rm(root, { recursive: true, force: true }));
	}

	return {
		status,
		start,
		cancel,
		remove,
		has: async (id) => (await engineHere()) && (await modelsHere()).some((model) => model.id === id),
		/** Answer with this model from now on. It loads in the background, and a question waits for it. */
		async serve(id) {
			const model = modelById(id) ?? catalogue.models.find((m) => m.id === id);
			const running = await theEngine();
			running.load(model).catch((err) => log(`[local] ${err.message}`));
			return serveModel({ engine: running, model, log });
		},
		async close() {
			control?.abort(new Error("Alpha is closing"));
			await engine?.close();
		},
	};
}
