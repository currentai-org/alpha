-- Down for 0059_open_webui_import_ids.sql. drizzle-kit has no down runner, so this file is run by
-- hand (psql) and its journal row removed with it. Dropping the table loses which Alpha rows an Open WebUI
-- import made, so a rerun would add each memory and note again.
DROP TABLE IF EXISTS "open_webui_import_ids";
