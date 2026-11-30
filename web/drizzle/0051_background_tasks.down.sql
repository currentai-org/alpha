-- Down for 0051_background_tasks.sql. drizzle-kit has no down runner, so this file is run by hand (psql) and
-- its journal row removed with it. Every background task's record on the deployment is deleted with the table.
DROP TABLE IF EXISTS "background_tasks";
