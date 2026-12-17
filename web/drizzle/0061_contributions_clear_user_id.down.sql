-- Down for 0061_contributions_clear_user_id.sql. drizzle-kit has no down runner, so this file is run by
-- hand (psql) and its journal row removed with it. There is nothing to restore: the cleared ids are gone,
-- and the column itself was never changed.
SELECT 1;
