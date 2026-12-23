// What Alpha can download to answer on the person's own computer: one engine and a few models, each pinned
// to an exact file by its checksum. Nothing here is in the installer, and nothing is fetched until asked for.

/**
 * Magnitude (https://github.com/magnitudedev/magnitude, Apache-2.0): only its inference server, not its app
 * or its updater. Sizes and checksums are from that release's magnitude-release.json, `unpacked` from the
 * archives. To move to a newer one, copy the new `icn-base-*` rows and run scripts/engine-check.mjs on each system.
 */
export const ENGINE = {
	name: "Magnitude",
	version: "0.3.51",
	from: "https://github.com/magnitudedev/magnitude/releases/download/%40magnitudedev/cli%400.3.51/",
	archives: {
		"linux-x64": {
			file: "magnitude-icn-base-linux-x64-gnu.tar.gz",
			bytes: 201803055,
			unpacked: 541624757,
			sha256: "2a9a19dd8f64aa384f1728bd7f5585afd800a752b91ff48d5b949de76e52be5b",
			build: "0.1.0+src.09936debc868d802e541c384",
		},
		"darwin-arm64": {
			file: "magnitude-icn-base-darwin-arm64.tar.gz",
			bytes: 125704107,
			unpacked: 337212321,
			sha256: "6d9fa75cadf35799942d9b7210357a2f8e62400466f062ba8e1f5392ec369c1b",
			build: "0.1.0+src.c543a085b292347eb695e8e8",
		},
		"darwin-x64": {
			file: "magnitude-icn-base-darwin-x64.tar.gz",
			bytes: 152998005,
			unpacked: 410776513,
			sha256: "1dd511f92eed44da49ecfbe85d5a0b53c06c60dc7053f508b5fd08c05a5f616c",
			build: "0.1.0+src.1d464136ba808d6f6d641cc1",
		},
		"win32-x64": {
			file: "magnitude-icn-base-windows-x64-msvc.tar.gz",
			bytes: 189177242,
			unpacked: 497851157,
			sha256: "1387f95efbbafa8b1a8e8a88a1ab2293aa45dfab4f80fce14547c885f3b30fe6",
			build: "0.1.0+src.40d214fdc00320312e69c4de",
		},
	},
};

/** The conversation length every model is loaded with. Memory use grows with it, and Alpha's turns fit. */
export const CONTEXT_TOKENS = 32_768;

/**
 * Smallest first. Every model is Apache-2.0 and downloads without an account.
 * `memory` is what the engine says the model needs to run (at CONTEXT_TOKENS for the two Qwen models).
 * `reads` is how much of the model is read for each word: all of it, or for the mixture model a part. It decides
 * the speed on a computer with no graphics card to use. `quality` picks the page's line on what to expect.
 */
export const MODELS = [
	{
		id: "qwen3.5-2b",
		quality: "small",
		name: "Qwen3.5 2B",
		maker: "Alibaba",
		page: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF",
		url: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf",
		bytes: 1280835840,
		sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
		memory: 2230606542,
		reads: 1.3e9,
	},
	{
		id: "qwen3.5-4b",
		quality: "medium",
		name: "Qwen3.5 4B",
		maker: "Alibaba",
		page: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF",
		url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf",
		bytes: 2740937888,
		sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
		memory: 4210792385,
		reads: 2.7e9,
	},
	{
		id: "inkling-2-mini",
		quality: "large",
		name: "Inkling 2 Mini",
		maker: "Thinking Machines",
		page: "https://huggingface.co/ISTA-DASLab/Inkling-2-Mini-GSQ-RCO-GGUF",
		url: "https://huggingface.co/ISTA-DASLab/Inkling-2-Mini-GSQ-RCO-GGUF/resolve/8b0c21abbd86a247864dfe7053506a0cd05441bb/Inkling-2-Mini-GSQ-RCO-IQ3_S.gguf",
		bytes: 11425259648,
		sha256: "8a3515374c3cd9b65a1677b17e805bb1e32df8e98756e5f0d2fe1837d62aa4cb",
		memory: 14790968976,
		reads: 2.4e9,
	},
	{
		id: "muse-glimmer-1.5-30b",
		quality: "large",
		name: "Muse Glimmer 1.5 30B",
		maker: "Meta",
		page: "https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-GGUF",
		url: "https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-GGUF/resolve/916bf4e6737f6e99751310a7d4c569f21da516aa/Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
		bytes: 15686273440,
		sha256: "ded20b3bb3e98b9872a53e6e4c59b4b2e4c77d793c9559ac5c534d415addeb91",
		memory: 17954317492,
		reads: 15.7e9,
	},
];

export const modelById = (id) => MODELS.find((model) => model.id === id);
/** The model's file in the models folder. The engine makes its own id from this name. */
export const modelFile = (model) => `${model.id}.gguf`;
