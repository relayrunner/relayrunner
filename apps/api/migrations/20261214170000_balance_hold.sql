-- Money set aside on a workspace's balance for one partner runner lease (src/holds.ts), keyed by
-- the lease's request. Placed only when the spendable balance covers it; settled when the lease's
-- receipt is written, released when the lease ends without a charge. workspace_id has no foreign
-- key, like receipt.
CREATE TABLE `balance_hold` (
	`request_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`provider` text NOT NULL,
	`label` text NOT NULL,
	`amount_micros` integer NOT NULL CHECK (`amount_micros` >= 0),
	`state` text NOT NULL CHECK (`state` IN ('active', 'settled', 'released')),
	`created_at` integer NOT NULL,
	`closed_at` integer
);
--> statement-breakpoint
CREATE INDEX `balance_hold_workspace_id_state_idx` ON `balance_hold` (`workspace_id`,`state`);
--> statement-breakpoint
CREATE INDEX `balance_hold_state_created_at_idx` ON `balance_hold` (`state`,`created_at`);
