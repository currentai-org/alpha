// Reads the committed Kitchen Sink data in kitchen-sink/ at the repository root.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';
import { Block, Profile, Request } from './schema';

export const KITCHEN_SINK_DIR = fileURLToPath(
	new URL('../../../../kitchen-sink/', import.meta.url)
);

const yamlIn = (dir: string) =>
	readdirSync(dir)
		.filter((f) => f.endsWith('.yaml'))
		.sort()
		.map((f) => ({ file: f, data: loadYaml(readFileSync(join(dir, f), 'utf8')) }));

/** Every block manifest. Throws on the first one that does not parse, naming its file. */
export function loadBlocks(root = KITCHEN_SINK_DIR): Block[] {
	return yamlIn(join(root, 'blocks')).map(({ file, data }) => {
		const r = Block.safeParse(data);
		if (!r.success) throw new Error(`blocks/${file}: ${r.error.message}`);
		if (`${r.data.id}.yaml` !== file)
			throw new Error(`blocks/${file}: id is ${r.data.id}; name the file after it`);
		return r.data;
	});
}

export function loadProfile(name: string, root = KITCHEN_SINK_DIR): Profile {
	return Profile.parse(loadYaml(readFileSync(join(root, 'profiles', `${name}.yaml`), 'utf8')));
}

export function loadRequests(root = KITCHEN_SINK_DIR): Request[] {
	return Request.array().parse(
		loadYaml(readFileSync(join(root, 'queue', 'requests.yaml'), 'utf8'))
	);
}
