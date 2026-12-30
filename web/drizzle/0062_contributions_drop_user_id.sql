-- "Get involved" form rows carry no session or account id. 0061 cleared the column and the release that
-- shipped it stopped writing it, so the column goes.
ALTER TABLE "contributions" DROP COLUMN IF EXISTS "user_id";
