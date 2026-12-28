CREATE TABLE "history_backfill" (
	"step" text PRIMARY KEY NOT NULL,
	"position" jsonb NOT NULL,
	"total" bigint NOT NULL,
	"done" boolean NOT NULL,
	"updated_at" bigint NOT NULL
);
