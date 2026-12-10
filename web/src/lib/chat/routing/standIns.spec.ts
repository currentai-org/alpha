import { afterEach, describe, expect, it } from "vitest";
import { catalog, catalogByGatewayId } from "./catalog";
import { setStandIns, standInFor, standingInFor } from "./standIns";

const bielik = catalog.find((m) => m.id === "bielik-11b")!;
const sibling = bielik.gatewayId!.replace(/v3\.\d+/, "v3.9");

describe("the deployment's stand-ins name a catalog model at the version that answers", () => {
	afterEach(() => setStandIns([]));

	it("renames the catalog entry everywhere it is read, and a reload without the stand-in names it as recorded", () => {
		const recorded = bielik.name;
		setStandIns([{ id: bielik.gatewayId!, answeredBy: sibling }]);
		expect(bielik.name).toBe("Bielik 11B v3.9");
		expect(catalog.find((m) => m.id === "bielik-11b")?.name).toBe("Bielik 11B v3.9");
		setStandIns([{ id: bielik.gatewayId! }]);
		expect(bielik.name).toBe(recorded);
		expect(standInFor(bielik.gatewayId)).toBeUndefined();
	});

	it("resolves the sibling's own id to the entry it answers for, so a receipt finds it in the catalogue", () => {
		expect(catalogByGatewayId(sibling)).toBeUndefined();
		setStandIns([{ id: bielik.gatewayId!, answeredBy: sibling }]);
		expect(catalogByGatewayId(sibling)?.id).toBe("bielik-11b");
		expect(standingInFor(sibling)).toBe(bielik.gatewayId!.toLowerCase());
	});
});
