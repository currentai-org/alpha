-- Down for 0060_first_sign_in.sql. drizzle-kit has no down runner, so this file is run by
-- hand (psql) and its journal row removed with it. Dropping the table forgets which account signed in
-- first, so the next sign-in records it again from the oldest account that signed up or holds a session.
DROP TABLE IF EXISTS "first_sign_in";
