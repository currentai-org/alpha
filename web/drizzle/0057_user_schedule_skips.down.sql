-- Down for 0057_user_schedule_skips.sql. drizzle-kit has no down runner, so this file is run by hand (psql) and its
-- journal row removed with it. Settings stops showing why a scheduled run was skipped.
ALTER TABLE "user_schedules" DROP COLUMN IF EXISTS "last_skip_reason";
ALTER TABLE "user_schedules" DROP COLUMN IF EXISTS "last_skipped_at";
