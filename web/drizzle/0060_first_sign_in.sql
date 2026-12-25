CREATE TABLE "first_sign_in" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "first_sign_in_single_row" CHECK ("first_sign_in"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "first_sign_in" ADD CONSTRAINT "first_sign_in_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;