// The master-key service of deploy/compose.yaml and selfhost/compose.yaml runs this on every start: it
// writes an age post-quantum identity to /keys/master.json the first time and never replaces it. /keys is
// the stack's keys/ directory on the host, a bind mount, so `docker compose down -v` leaves it and
// backup.sh never copies it beside the files it seals. web/scripts/lib/masterKey.mjs reads it when web and
// the worker start.
//
// It reaches the container from this checkout, not from the image, so a compose file ahead of its image
// still starts: age-encryption is a dependency of every release. It is mounted into the image's working
// directory, where node finds web's node_modules. It runs as root only to hand the file to the app's user
// (uid 1000), and "wx" refuses to write over a key that is already there.
import fs from "node:fs";

const path = "/keys/master.json";
if (fs.existsSync(path)) {
	console.log(`master key: ${path} already exists; left as it is`);
} else {
	const { generateHybridIdentity } = await import("age-encryption");
	const kid = "k" + new Date().toISOString().slice(0, 10).replaceAll("-", "");
	const identities = { [kid]: await generateHybridIdentity() };
	fs.writeFileSync(path, JSON.stringify({ active: kid, identities }) + "\n", { flag: "wx", mode: 0o400 });
	fs.chownSync(path, 1000, 1000);
	console.log(`master key: wrote ${path} (kid ${kid}). Back it up apart from your backups.`);
}
