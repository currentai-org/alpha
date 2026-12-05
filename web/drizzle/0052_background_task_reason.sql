ALTER TABLE "background_tasks" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "background_tasks" ADD COLUMN "dismissed_at" timestamp with time zone;