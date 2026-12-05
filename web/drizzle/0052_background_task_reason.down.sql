-- Down for 0052_background_task_reason.sql. drizzle-kit has no down runner, so this file is run by hand (psql) and
-- its journal row removed with it. A failed task's reason and a dismissed notice are lost; canceled tasks keep
-- their state, which an older build reads as neither on its way nor resumable.
ALTER TABLE "background_tasks" DROP COLUMN IF EXISTS "dismissed_at";
ALTER TABLE "background_tasks" DROP COLUMN IF EXISTS "reason";
