-- Down for 0062_contributions_drop_user_id.sql. drizzle-kit has no down runner, so this file is run by
-- hand (psql) and its journal row removed with it. The column comes back empty and nullable; no value
-- is restored, since 0061 had already cleared them.
ALTER TABLE "contributions" ADD COLUMN IF NOT EXISTS "user_id" text;
