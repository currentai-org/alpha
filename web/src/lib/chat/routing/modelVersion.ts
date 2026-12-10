// Model ids that differ only in a minor version. No imports, so a route or the browser can use it
// without loading the registry's dependencies.

/** An id's version as `<prefix>v<major>.<minor><suffix>`; ids without one have no siblings. */
export const VERSIONED = /^(.*[-_/]v)(\d+)\.(\d+)(.*)$/i;

/** Whether two ids name the same model at different minor versions of one major version. */
export function isMinorSibling(a: string, b: string): boolean {
	const x = VERSIONED.exec(a);
	const y = VERSIONED.exec(b);
	if (!x || !y) return false;
	const family = (v: RegExpExecArray) => `${v[1]}${v[2]}.${v[4]}`.toLowerCase();
	return family(x) === family(y) && Number(x[3]) !== Number(y[3]);
}

/**
 * `name` with its version replaced by the one `servedId` carries, so a label names the version that
 * answers: "Bielik 11B v3" served as `…-v3.2-…` reads "Bielik 11B v3.2". A name with no version gets
 * it appended. A served id with no version leaves the name as it is.
 */
export function versionedName(name: string, servedId: string): string {
	const v = VERSIONED.exec(servedId);
	if (!v) return name;
	const version = `v${v[2]}.${v[3]}`;
	return /\bv\d+(\.\d+)?$/i.test(name) ? name.replace(/\bv\d+(\.\d+)?$/i, version) : `${name} ${version}`;
}
