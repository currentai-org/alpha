// Model ids that differ only in a minor version. No imports, so a route can use it without loading
// the registry's dependencies.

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
