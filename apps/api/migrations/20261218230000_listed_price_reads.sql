-- The daily check stores the prices each provider's version 2 price file lists, so prices are read
-- live only by the check: each listed price says when the check last read it in the file
-- (last_read_at, null for one only read when a lease was priced), and price_check says when the
-- check last read the provider's prices (prices_read_at). The prices in force are those whose
-- last_read_at is the provider's prices_read_at; the rest are their history. tier is copied out of
-- entry so the standard and tiered machines of one shape can be told apart without reading JSON.
ALTER TABLE `provider_listed_price` ADD `tier` text;
--> statement-breakpoint
UPDATE `provider_listed_price` SET `tier` = json_extract(`entry`, '$.tier');
--> statement-breakpoint
ALTER TABLE `provider_listed_price` ADD `last_read_at` integer;
--> statement-breakpoint
CREATE INDEX `provider_listed_price_read_idx` ON `provider_listed_price` (`provider`,`last_read_at`);
--> statement-breakpoint
ALTER TABLE `price_check` ADD `prices_read_at` integer;
