-- A workspace's auto top-up: the card saved for it and when to charge it (src/auto-top-up.ts).
CREATE TABLE `auto_top_up` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`enabled` integer NOT NULL,
	`threshold_cents` integer NOT NULL,
	`amount_cents` integer NOT NULL,
	`payment_method_id` text,
	`card_brand` text,
	`card_last4` text,
	`card_exp_month` integer,
	`card_exp_year` integer,
	`charging_until` integer,
	`failure` text,
	`failure_message` text,
	`failed_at` integer,
	`updated_by` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
