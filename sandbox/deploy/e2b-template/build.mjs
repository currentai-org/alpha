// Build the `sandbox` template on our E2B install from the sandbox image IMAGE_REF (repository@sha256:…, a digest
// host-template.sh took from the image's verified signature). Run on the E2B host, in the node-e2b image Embed ships,
// the way its own base-template service runs. One fromImage step makes one layer; the image itself is built and
// signed by sandbox-image.yml from ./Dockerfile.
import { Template } from 'e2b'

const alias = process.env.E2B_TEMPLATE_ALIAS || 'sandbox'
const ref = process.env.IMAGE_REF || ''
if (!process.env.E2B_API_URL || !process.env.E2B_API_KEY || !/@sha256:[0-9a-f]{64}$/.test(ref)) {
  console.error('build-sandbox-template: E2B_API_URL, E2B_API_KEY and IMAGE_REF (by digest) are required')
  process.exit(2)
}
const started = Date.now()
await Template.build(Template().fromImage(ref), alias, {
  cpuCount: 2,
  // A running sandbox reserves its whole guest memory from the host's hugepage pool, so this size
  // divides the pool. An agent turn peaked under the 985 MB the bwrap machine had (api/app.py, _rlimit_prefix).
  memoryMB: 1024,
  onBuildLogs: (entry) => console.log(String(entry)),
})
console.log(`build-sandbox-template: ${alias} from ${ref} ready in ${Math.round((Date.now() - started) / 1000)}s`)
