-- Down for 0063_member_org_user_unique.sql. drizzle-kit has no down runner, so this file is run by hand
-- (psql) and its journal row removed with it. The duplicate rows 0063 deleted are not restored.
DROP INDEX IF EXISTS "member_org_user_unique";
