CREATE TABLE `provider_api` (
	`provider` text PRIMARY KEY NOT NULL,
	`base_url` text NOT NULL,
	`api_key` text,
	`key_hint` text,
	`updated_at` integer NOT NULL,
	`updated_by` text
);
