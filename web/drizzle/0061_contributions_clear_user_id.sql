-- "Get involved" form rows no longer carry a session or account id. Clear the ids rows already hold.
-- The column stays (already nullable) so the release before this one can still insert; a later
-- migration drops it.
UPDATE "contributions" SET "user_id" = NULL WHERE "user_id" IS NOT NULL;
