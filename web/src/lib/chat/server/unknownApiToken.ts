/** A chat API request carried a bearer token and no session. hooks/handle.ts answers it 401. */
export class UnknownApiToken extends Error {
	constructor() {
		super("Unauthorized");
		this.name = "UnknownApiToken";
	}
}
