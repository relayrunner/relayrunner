-- The rows each provider's version 2 price file held when the daily check read it, so their prices
-- are kept (with history) rather than read live, and when each provider's rows were last read.
CREATE TABLE `provider_published_price` (
	`provider` text NOT NULL,
	`price_row_id` text NOT NULL,
	`first_read_at` integer NOT NULL,
	`last_read_at` integer NOT NULL,
	PRIMARY KEY(`provider`, `price_row_id`),
	FOREIGN KEY (`price_row_id`) REFERENCES `price_row`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `provider_published_price_read_idx` ON `provider_published_price` (`provider`,`last_read_at`);
--> statement-breakpoint
ALTER TABLE `price_check` ADD `rows_read_at` integer;
