CREATE TABLE "ip_pepper" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"value" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ip_pepper_single_row" CHECK ("ip_pepper"."id" = 1)
);
