CREATE TABLE "open_webui_import_ids" (
	"kind" text NOT NULL,
	"user_id" text NOT NULL,
	"source_id" text NOT NULL,
	"alpha_id" text NOT NULL,
	"source_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "open_webui_import_ids_kind_user_id_source_id_pk" PRIMARY KEY("kind","user_id","source_id")
);
--> statement-breakpoint
ALTER TABLE "open_webui_import_ids" ADD CONSTRAINT "open_webui_import_ids_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;