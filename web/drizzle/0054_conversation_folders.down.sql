-- Down for 0054_conversation_folders.sql. drizzle-kit has no down runner, so this file is run by hand
-- (psql) and its journal row removed with it. Dropping these loses every folder and every chat's place
-- in one; the conversations themselves are untouched.
DROP INDEX IF EXISTS "conversations_user_folder_idx";
ALTER TABLE "conversations" DROP COLUMN IF EXISTS "folder_id";
DROP TABLE IF EXISTS "conversation_folders";
