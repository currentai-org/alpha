-- Which sessions with an outside agent (ACP_AGENTS) belong to whom. The agent keeps the conversation.
CREATE TABLE "acp_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"agent" text NOT NULL,
	"session_id" text NOT NULL,
	"title" text,
	"shared_servers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "acp_sessions" ADD CONSTRAINT "acp_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "acp_sessions_agent_session_idx" ON "acp_sessions" USING btree ("agent","session_id");--> statement-breakpoint
CREATE INDEX "acp_sessions_user_agent_idx" ON "acp_sessions" USING btree ("user_id","agent","updated_at");