CREATE TABLE "background_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"origin_generation_id" text,
	"generation_id" text,
	"task" text NOT NULL,
	"web_search_mode" text DEFAULT 'off' NOT NULL,
	"state" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "background_tasks" ADD CONSTRAINT "background_tasks_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "background_tasks_conversation_idx" ON "background_tasks" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "background_tasks_state_idx" ON "background_tasks" USING btree ("state","updated_at");