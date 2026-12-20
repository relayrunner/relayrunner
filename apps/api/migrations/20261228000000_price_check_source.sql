-- Whose file a provider's stored prices were read from: its own version 2 price file (`provider`),
-- or our copy of it in the catalog (`catalog`), which the daily check now stores for a provider that
-- publishes none. Every read stored so far was a provider's own.
ALTER TABLE `price_check` ADD `prices_source` text;--> statement-breakpoint
UPDATE `price_check` SET `prices_source` = 'provider' WHERE `prices_read_at` IS NOT NULL;
