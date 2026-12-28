-- A provider whose adapter calls its own API (not the Provider API spec) saves only a key, so the
-- base URL becomes optional. SQLite can't drop NOT NULL in place, so the table is rebuilt.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_provider_api` (
	`provider` text PRIMARY KEY NOT NULL,
	`base_url` text,
	`api_key` text,
	`key_hint` text,
	`updated_at` integer NOT NULL,
	`updated_by` text
);
--> statement-breakpoint
INSERT INTO `__new_provider_api`("provider", "base_url", "api_key", "key_hint", "updated_at", "updated_by") SELECT "provider", "base_url", "api_key", "key_hint", "updated_at", "updated_by" FROM `provider_api`;--> statement-breakpoint
DROP TABLE `provider_api`;--> statement-breakpoint
ALTER TABLE `__new_provider_api` RENAME TO `provider_api`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
