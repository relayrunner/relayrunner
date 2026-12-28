-- What else the daily check keeps from a provider's version 2 price file, so nothing reads the file
-- live but the check: its Provider API facts (`api` block), and a read held for an operator because
-- a price moved more than 2x (`held`: when it was read, the listed prices it held, and its `api`
-- block). A finding a held read raised names the listed price it's about.
ALTER TABLE `price_check` ADD `api` text;
--> statement-breakpoint
ALTER TABLE `price_check` ADD `held` text;
--> statement-breakpoint
ALTER TABLE `price_finding` ADD `listed_price_id` text;
