-- Operators' switches for each method to use a provider: its subscription (GitHub App labels), a key
-- the workspace connects, or RelayRunner's account paid from the balance. Null keeps the code's
-- choice (builtMethods in @relayrunner/providers/catalog).
ALTER TABLE `provider` ADD `subscription_method_enabled` integer;--> statement-breakpoint
ALTER TABLE `provider` ADD `byok_method_enabled` integer;--> statement-breakpoint
ALTER TABLE `provider` ADD `balance_method_enabled` integer;
