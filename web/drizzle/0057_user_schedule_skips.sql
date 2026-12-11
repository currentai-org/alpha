ALTER TABLE "user_schedules" ADD COLUMN "last_skipped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_schedules" ADD COLUMN "last_skip_reason" text;