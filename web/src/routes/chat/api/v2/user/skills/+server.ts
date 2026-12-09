import type { RequestHandler } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { listSkills } from "$lib/chat/server/db/skills";
import { skillsEnabled } from "$lib/chat/server/skills/forTurn";

// The caller's own skills, name and description only: the composer lists them when a message starts
// with /. Signed out, or with skills off, the list is empty, since a /name would run nothing.
export const GET: RequestHandler = async ({ locals }) => {
	const userId = locals.user?._id?.toString();
	if (!userId || !skillsEnabled()) return json({ skills: [] });
	const skills = await listSkills(userId);
	return json({ skills: skills.map((s) => ({ name: s.name, description: s.description })) });
};
