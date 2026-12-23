import { m } from "$lib/paraglide/messages.js";
import { formatElapsedShort, formatEnergyShort } from "./energyEstimate";

/** The session's two headline figures as the closed meter shows and says them. */
export function footprintShort(session: {
	hasEnergy: boolean;
	hasActivity: boolean;
	energyWh: number;
	elapsedMs: number;
}): { energy: string; time: string } {
	return {
		energy:
			session.hasEnergy || !session.hasActivity ? formatEnergyShort(session.energyWh) : m.chat_footprintNoEstimateShort(),
		time: formatElapsedShort(session.elapsedMs),
	};
}
