-- Money a payment's refund or dispute took off a workspace's balance, or a won dispute put back
-- (src/reversals.ts, docs/stripe.md). Append-only like balance_credit: amount_micros is signed, below
-- zero when money came off. The balance is credits minus receipts plus these. workspace_id has no
-- foreign key, for the same reason as balance_credit's.
CREATE TABLE `balance_adjustment` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`github_account_id` integer NOT NULL,
	`amount_micros` integer NOT NULL CHECK (`amount_micros` <> 0),
	`reason` text NOT NULL,
	`credit_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`stripe_charge_id` text NOT NULL,
	`stripe_object_id` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `balance_adjustment_idempotency_key_unique` ON `balance_adjustment` (`idempotency_key`);
--> statement-breakpoint
CREATE INDEX `balance_adjustment_workspace_id_created_at_idx` ON `balance_adjustment` (`workspace_id`,`created_at`);
