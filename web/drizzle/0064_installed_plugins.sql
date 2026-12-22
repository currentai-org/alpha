CREATE TABLE "installed_plugins" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"plugin_id" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "skills" ADD COLUMN "installed_plugin_id" text;--> statement-breakpoint
ALTER TABLE "user_mcp_servers" ADD COLUMN "installed_plugin_id" text;--> statement-breakpoint
ALTER TABLE "installed_plugins" ADD CONSTRAINT "installed_plugins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "installed_plugins_user_plugin_idx" ON "installed_plugins" USING btree ("user_id","plugin_id");--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_installed_plugin_id_installed_plugins_id_fk" FOREIGN KEY ("installed_plugin_id") REFERENCES "public"."installed_plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_mcp_servers" ADD CONSTRAINT "user_mcp_servers_installed_plugin_id_installed_plugins_id_fk" FOREIGN KEY ("installed_plugin_id") REFERENCES "public"."installed_plugins"("id") ON DELETE cascade ON UPDATE no action;