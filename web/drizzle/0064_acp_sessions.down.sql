-- Down for 0064_acp_sessions.sql. drizzle-kit has no down runner, so this file is run by hand (psql) and
-- its journal row removed with it. Who started which agent session is lost; the agents keep the sessions.
DROP TABLE IF EXISTS "acp_sessions";
