-- Down for 0064_installed_plugins.sql. drizzle-kit has no down runner, so this file is run by hand (psql)
-- and its journal row removed with it. What plugins added stays, as skills and servers of the person's own.
ALTER TABLE "skills" DROP COLUMN IF EXISTS "installed_plugin_id";
ALTER TABLE "user_mcp_servers" DROP COLUMN IF EXISTS "installed_plugin_id";
DROP TABLE IF EXISTS "installed_plugins";
