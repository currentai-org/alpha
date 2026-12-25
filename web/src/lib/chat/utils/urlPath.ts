import { error } from "@sveltejs/kit";

// SvelteKit decodes route parameters before a page sees them, so an id or model name put back into a URL
// has to be encoded again. A `.` or `..` segment cannot be: `encodeURIComponent` leaves periods alone, and
// the URL parser treats `%2e%2e` as `..` too. Those names, and empty ones, match nothing, so they are
// answered "not found" before any request is made.

/** One value as one path segment: a slash or backslash inside it stays part of the name. */
export function pathSegment(value: string): string {
	if (value === "" || value === "." || value === "..") error(404, "Not found");
	return encodeURIComponent(value);
}

/** A name that may hold slashes, such as the model id `org/name`: each segment encoded, the slashes kept. */
export function pathSegments(value: string): string {
	return value.split("/").map(pathSegment).join("/");
}
