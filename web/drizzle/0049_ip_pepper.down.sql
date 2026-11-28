-- Down for 0049_ip_pepper.sql. drizzle-kit has no down runner, so this file is run by hand (psql) and
-- its journal row removed with it. A self-host with no CONTRIBUTION_IP_PEPPER then generates a new
-- pepper at next boot, which only resets the per-address counts.
DROP TABLE IF EXISTS "ip_pepper";
