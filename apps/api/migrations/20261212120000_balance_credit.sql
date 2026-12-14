-- Money a workspace put on its balance (docs/stripe.md). Append-only: a row is never updated or
-- deleted, and the balance is the sum of a workspace's rows, read when needed. workspace_id has no
-- foreign key on purpose: money already paid outlives an uninstalled or deleted workspace, and an
-- operator finds it again by github_account_id or stripe_customer_id.
CREATE TABLE `balance_credit` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`github_account_id` integer NOT NULL,
	`amount_micros` integer NOT NULL CHECK (`amount_micros` > 0),
	`source` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`stripe_payment_intent_id` text,
	`stripe_checkout_session_id` text,
	`stripe_customer_id` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `balance_credit_idempotency_key_unique` ON `balance_credit` (`idempotency_key`);
--> statement-breakpoint
CREATE INDEX `balance_credit_workspace_id_created_at_idx` ON `balance_credit` (`workspace_id`,`created_at`);
