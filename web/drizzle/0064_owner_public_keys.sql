CREATE TABLE "owner_public_keys" (
	"owner" text NOT NULL,
	"purpose" text NOT NULL,
	"public_key" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "owner_public_keys_owner_purpose_pk" PRIMARY KEY("owner","purpose")
);
