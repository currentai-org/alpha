ALTER TABLE "background_tasks" ADD COLUMN "confirm_id" text;--> statement-breakpoint
ALTER TABLE "background_tasks" ADD COLUMN "confirm_call" text;--> statement-breakpoint
ALTER TABLE "background_tasks" ADD COLUMN "confirm_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "background_tasks" ADD COLUMN "paused_rounds" jsonb;