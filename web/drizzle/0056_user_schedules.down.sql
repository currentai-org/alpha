-- Down for 0056_user_schedules.sql. drizzle-kit has no down runner, so this file is run by hand (psql) and its
-- journal row removed with it. Dropping these loses every schedule a person set; their past runs stay as
-- ordinary background tasks. The pg-boss schedules are left behind and remove themselves at their next firing
-- only while the code that fires them still runs, so on a full rollback also run:
--   DELETE FROM pgboss.schedule WHERE name = 'user-schedule';
ALTER TABLE "background_tasks" DROP CONSTRAINT IF EXISTS "background_tasks_schedule_id_user_schedules_id_fk";
DROP INDEX IF EXISTS "background_tasks_schedule_idx";
ALTER TABLE "background_tasks" DROP COLUMN IF EXISTS "schedule_id";
DROP TABLE IF EXISTS "user_schedules";
