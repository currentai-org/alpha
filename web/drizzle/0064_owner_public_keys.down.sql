-- Down for 0064_owner_public_keys.sql. drizzle-kit has no down runner, so this file is run by hand
-- (psql) and its journal row removed with it. No key is lost: the table holds copies of public keys only.
DROP TABLE IF EXISTS "owner_public_keys";
