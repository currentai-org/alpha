import { error, type RequestHandler } from "@sveltejs/kit";
import { skillByName, skillFilesOf } from "$lib/chat/server/db/skills";
import { skillsEnabled } from "$lib/chat/server/skills/forTurn";
import { zipSkill } from "$lib/chat/shared/skillBundle";

// Downloads one of the caller's skills as <name>.skill: its folder zipped, SKILL.md exactly as uploaded
// (shared/skillBundle.ts zipSkill). Uploading the file again gives back the same skill, and other
// assistants that take a zipped skill folder can read it. Only the owner's skills are reachable.
export const GET: RequestHandler = async ({ locals, params }) => {
	const userId = locals.user?._id?.toString();
	if (!userId || !skillsEnabled()) error(404, "No such skill");
	const skill = await skillByName(userId, params.name ?? "");
	if (!skill) error(404, "No such skill");
	const files = await skillFilesOf(userId, skill.id);
	const zip = zipSkill({ name: skill.name, source: skill.source, files: files.map((f) => ({ path: f.path, bytes: new Uint8Array(f.data) })) });
	const body = Buffer.from(zip);
	return new Response(body, {
		headers: {
			"Content-Type": "application/zip",
			"Content-Disposition": `attachment; filename="${skill.name}.skill"`,
			"Content-Length": body.length.toString(),
			"Cache-Control": "private, no-store",
		},
	});
};
