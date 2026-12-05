-- Down for 0053_background_task_parked.sql. drizzle-kit has no down runner, so this file is run by hand (psql) and
-- its journal row removed with it. Move parked tasks to failed first: an older build has no way to resume one.
UPDATE "background_tasks" SET "state" = 'failed', "reason" = 'expired' WHERE "state" = 'parked';
ALTER TABLE "background_tasks" DROP COLUMN IF EXISTS "paused_rounds";
ALTER TABLE "background_tasks" DROP COLUMN IF EXISTS "confirm_deadline_at";
ALTER TABLE "background_tasks" DROP COLUMN IF EXISTS "confirm_call";
ALTER TABLE "background_tasks" DROP COLUMN IF EXISTS "confirm_id";
