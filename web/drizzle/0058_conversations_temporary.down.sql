-- Down for 0058_conversations_temporary.sql. drizzle-kit has no down runner, so this file is run by
-- hand (psql) and its journal row removed with it. Dropping the column turns every temporary chat
-- still in the table into an ordinary one that shows in its owner's list.
ALTER TABLE "conversations" DROP COLUMN IF EXISTS "temporary";
