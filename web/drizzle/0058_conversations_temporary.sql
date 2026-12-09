ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "temporary" boolean DEFAULT false NOT NULL;
