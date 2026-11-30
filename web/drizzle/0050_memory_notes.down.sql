-- Down for 0050_memory_notes.sql. drizzle-kit has no down runner, so this file is run by hand (psql) and
-- its journal row removed with it. Every memory note on the deployment is deleted with the table.
DROP TABLE IF EXISTS "memory_notes";
