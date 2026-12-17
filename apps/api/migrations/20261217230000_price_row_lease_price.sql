-- The price-file rows Provider API leases are priced at (never edited, one per distinct row as
-- read), and each lease's link to them, one per priced item.
CREATE TABLE `price_row` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`rate` text NOT NULL,
	`item` text NOT NULL,
	`basis` text NOT NULL,
	`unit` text NOT NULL,
	`price_usd` text NOT NULL,
	`minimum_seconds` integer NOT NULL,
	`increment_seconds` integer NOT NULL,
	`effective_from` text,
	`entry` text NOT NULL,
	`first_seen_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `price_row_provider_rate_idx` ON `price_row` (`provider`,`rate`);
--> statement-breakpoint
CREATE TABLE `lease_price` (
	`request_id` text NOT NULL,
	`item` text NOT NULL,
	`price_row_id` text NOT NULL,
	PRIMARY KEY(`request_id`, `item`),
	FOREIGN KEY (`request_id`) REFERENCES `runner_request`(`request_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`price_row_id`) REFERENCES `price_row`(`id`) ON UPDATE no action ON DELETE no action
);
