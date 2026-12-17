-- The price-file row a Provider API lease is priced at, stamped when RelayRunner asks for it.
ALTER TABLE `runner_request` ADD `price_usd` text;--> statement-breakpoint
ALTER TABLE `runner_request` ADD `price_unit` text;--> statement-breakpoint
ALTER TABLE `runner_request` ADD `minimum_seconds` integer;--> statement-breakpoint
ALTER TABLE `runner_request` ADD `increment_seconds` integer;--> statement-breakpoint
-- Leases from before: the mock's price file rows when they were made (relayrunner/mock-provider
-- src/rates.ts), so they settle at the price they were accepted at.
UPDATE `runner_request` SET `price_usd` = '0.216', `price_unit` = 'machine_hour', `minimum_seconds` = 60, `increment_seconds` = 1
  WHERE `provider` = 'mock' AND `rate` = 'mock-2vcpu-linux' AND `price_usd` IS NULL;--> statement-breakpoint
UPDATE `runner_request` SET `price_usd` = '0.396', `price_unit` = 'machine_hour', `minimum_seconds` = 60, `increment_seconds` = 1
  WHERE `provider` = 'mock' AND `rate` = 'mock-4vcpu-linux' AND `price_usd` IS NULL;
