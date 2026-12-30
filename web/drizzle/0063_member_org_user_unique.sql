-- One person has at most one membership in a workspace. Remove deletes one member row by its id, so a
-- second row kept a removed person's access. Rows already duplicated are reduced to one per person and
-- workspace before the index is built: an owner row first, then an admin row, then the oldest.
-- The lock stops a new duplicate from arriving between the delete and the index.
LOCK TABLE "member" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
DELETE FROM "member" WHERE "id" IN (
	SELECT "id" FROM (
		SELECT "id", row_number() OVER (
			PARTITION BY "organization_id", "user_id"
			ORDER BY
				CASE
					WHEN 'owner' = ANY (string_to_array(replace("role", ' ', ''), ',')) THEN 0
					WHEN 'admin' = ANY (string_to_array(replace("role", ' ', ''), ',')) THEN 1
					ELSE 2
				END,
				"created_at",
				"id"
		) AS "place"
		FROM "member"
	) AS "ranked"
	WHERE "place" > 1
);--> statement-breakpoint
CREATE UNIQUE INDEX "member_org_user_unique" ON "member" USING btree ("organization_id","user_id");
