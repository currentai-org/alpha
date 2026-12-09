// The long-lived branches (scripts/lib/integration-refs.json). The develop host builds from one of them
// (`main`, as deploy.yml runs it), and a per-PR preview never does, so code that treats the develop host
// apart from a throwaway preview asks this rather than comparing a ref to one branch name.
import refs from '../../../scripts/lib/integration-refs.json';

const INTEGRATION_REFS = new Set<string>([refs.production, ...refs.staging]);

/** True for a long-lived branch's ref, false for a per-ticket branch, a release tag or no ref. */
export function isIntegrationRef(ref: string | undefined): boolean {
	return !!ref && INTEGRATION_REFS.has(ref);
}
