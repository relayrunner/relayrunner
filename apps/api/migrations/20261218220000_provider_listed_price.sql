-- Names the stored copies of providers' price-file prices for what they are: listed prices.
-- price_row becomes provider_listed_price (ids prw_ -> lpr_), with when the daily check first and
-- last read each one; lease_price links leases to it by listed_price_id. Purchases and receipts name
-- the listed price they were charged at instead of copying its key as `rate`, and runner_request's
-- `rate`, a copy of lease_price, goes.
PRAGMA defer_foreign_keys = on;
--> statement-breakpoint
CREATE TABLE `provider_listed_price` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`price_key` text NOT NULL,
	`item` text NOT NULL,
	`basis` text NOT NULL,
	`unit` text NOT NULL,
	`price_usd` text NOT NULL,
	`minimum_seconds` integer NOT NULL,
	`increment_seconds` integer NOT NULL,
	`effective_from` text,
	`entry` text NOT NULL,
	`first_read_at` integer NOT NULL,
	`last_read_at` integer
);
--> statement-breakpoint
INSERT INTO `provider_listed_price`
	SELECT 'lpr_' || substr(`id`, 5), `provider`, `rate`, `item`, `basis`, `unit`, `price_usd`,
		`minimum_seconds`, `increment_seconds`, `effective_from`, `entry`, `first_seen_at`, NULL
	FROM `price_row`;
--> statement-breakpoint
CREATE INDEX `provider_listed_price_key_idx` ON `provider_listed_price` (`provider`,`price_key`);
--> statement-breakpoint
CREATE INDEX `provider_listed_price_read_idx` ON `provider_listed_price` (`provider`,`last_read_at`);
--> statement-breakpoint
CREATE TABLE `lease_price_new` (
	`request_id` text NOT NULL,
	`item` text NOT NULL,
	`listed_price_id` text NOT NULL,
	PRIMARY KEY(`request_id`, `item`),
	FOREIGN KEY (`request_id`) REFERENCES `runner_request`(`request_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`listed_price_id`) REFERENCES `provider_listed_price`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `lease_price_new`
	SELECT `request_id`, `item`, 'lpr_' || substr(`price_row_id`, 5) FROM `lease_price`;
--> statement-breakpoint
ALTER TABLE `purchase` ADD `listed_price_id` text;
--> statement-breakpoint
UPDATE `purchase` SET `listed_price_id` = (
	SELECT `listed_price_id` FROM `lease_price_new` l
	WHERE l.`request_id` = `purchase`.`request_id` AND l.`item` = 'machine'
);
--> statement-breakpoint
ALTER TABLE `purchase` DROP COLUMN `rate`;
--> statement-breakpoint
ALTER TABLE `receipt` ADD `listed_price_id` text;
--> statement-breakpoint
UPDATE `receipt` SET `listed_price_id` = (
	SELECT `listed_price_id` FROM `lease_price_new` l
	WHERE l.`request_id` = `receipt`.`request_id` AND l.`item` = 'machine'
);
--> statement-breakpoint
ALTER TABLE `receipt` DROP COLUMN `rate`;
--> statement-breakpoint
DROP TABLE `lease_price`;
--> statement-breakpoint
ALTER TABLE `lease_price_new` RENAME TO `lease_price`;
--> statement-breakpoint
DROP TABLE `price_row`;
--> statement-breakpoint
ALTER TABLE `runner_request` DROP COLUMN `rate`;
--> statement-breakpoint
ALTER TABLE `price_check` ADD `prices_read_at` integer;
