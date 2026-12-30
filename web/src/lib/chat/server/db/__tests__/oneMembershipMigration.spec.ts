/**
 * Migration 0063 on a database that already holds duplicate memberships: one row is left for each
 * person and workspace, an owner or admin role is kept if any of their rows had one, and every other
 * membership stays as it was.
 *
 * It runs the real migrator in a database made for this file: up to 0062, then the rows, then 0063.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationDatabaseUrl } from "../../../../../../scripts/lib/migrationDatabaseUrl.mjs";

const DRIZZLE = new URL("../../../../../../drizzle/", import.meta.url).pathname;

/** A copy of the migrations folder whose journal stops at migration `last`. */
function migrationsThrough(last: number): string {
	const dir = mkdtempSync(join(tmpdir(), "migrations-"));
	cpSync(DRIZZLE, dir, { recursive: true });
	const path = join(dir, "meta/_journal.json");
	const journal = JSON.parse(readFileSync(path, "utf8"));
	journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= last);
	writeFileSync(path, JSON.stringify(journal));
	return dir;
}

describe.sequential("migration 0063 on a database with duplicate memberships", () => {
	const name = `one_membership_${process.pid}_${Date.now()}`;
	const url = new URL(migrationDatabaseUrl().url!);
	const server = postgres(url.href, { max: 1, onnotice: () => {} });
	url.pathname = `/${name}`;
	const folders: string[] = [];
	let sql: ReturnType<typeof postgres>;

	const apply = async (last: number) => {
		const folder = migrationsThrough(last);
		folders.push(folder);
		await migrate(drizzle(sql), { migrationsFolder: folder });
	};

	beforeAll(async () => {
		await server.unsafe(`CREATE DATABASE "${name}"`);
		sql = postgres(url.href, { max: 1, onnotice: () => {} });
		await apply(62);
	}, 120_000);

	afterAll(async () => {
		await sql?.end({ timeout: 5 });
		await server.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
		await server.end({ timeout: 5 });
		for (const folder of folders) rmSync(folder, { recursive: true, force: true });
	});

	it("leaves one row per person and workspace, keeps the higher role, and touches no other membership", async () => {
		for (const id of ["ada", "bea", "cy", "dee"])
			await sql`INSERT INTO "user" (id, name, email) VALUES (${id}, ${id}, ${`${id}@example.org`})`;
		for (const id of ["w1", "w2"])
			await sql`INSERT INTO "organization" (id, name, slug, created_at) VALUES (${id}, ${id}, ${id}, now())`;
		const rows: [id: string, workspace: string, person: string, role: string, day: number][] = [
			// The admin row is the newer one, so keeping the oldest row would lose the role.
			["ada-member", "w1", "ada", "member", 1],
			["ada-admin", "w1", "ada", "admin", 2],
			// The owner role inside a list, with an older admin row beside it.
			["bea-admin", "w1", "bea", "admin", 1],
			["bea-owner", "w1", "bea", "member,owner", 2],
			// Equal roles: the oldest row stays.
			["cy-new", "w1", "cy", "member", 3],
			["cy-old", "w1", "cy", "member", 1],
			["cy-mid", "w1", "cy", "member", 2],
			// Not duplicates: the same people in another workspace, and a person with one row.
			["ada-w2", "w2", "ada", "member", 1],
			["bea-w2", "w2", "bea", "admin", 1],
			["dee", "w1", "dee", "member", 1],
		];
		for (const [id, workspace, person, role, day] of rows)
			await sql`INSERT INTO "member" (id, organization_id, user_id, role, created_at)
				VALUES (${id}, ${workspace}, ${person}, ${role}, ${`2026-01-0${day}T00:00:00Z`})`;

		await apply(63);

		const left = await sql`SELECT id, role FROM "member" ORDER BY id`;
		expect(left.map((r) => [r.id, r.role])).toEqual([
			["ada-admin", "admin"],
			["ada-w2", "member"],
			["bea-owner", "member,owner"],
			["bea-w2", "admin"],
			["cy-old", "member"],
			["dee", "member"],
		]);
		await expect(
			sql`INSERT INTO "member" (id, organization_id, user_id, role, created_at) VALUES ('again', 'w1', 'dee', 'member', now())`
		).rejects.toMatchObject({ code: "23505" });
	}, 60_000);
});
