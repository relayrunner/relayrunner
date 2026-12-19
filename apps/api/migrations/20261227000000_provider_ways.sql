-- Operators' switches for each way to use a provider: its subscription (GitHub App labels), a key
-- the workspace connects, or RelayRunner's account paid from the balance. Null keeps the code's
-- choice (builtWays in @relayrunner/providers/catalog).
ALTER TABLE `provider` ADD `way_subscription` integer;--> statement-breakpoint
ALTER TABLE `provider` ADD `way_key` integer;--> statement-breakpoint
ALTER TABLE `provider` ADD `way_balance` integer;
