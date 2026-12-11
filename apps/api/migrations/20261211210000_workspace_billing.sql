-- The Stripe customer a workspace pays through, and its subscription (docs/stripe.md). Kept apart
-- from workspace_plan, which goes away when the workspace is back on free, so a returning customer
-- keeps their customer and their billing history.
CREATE TABLE `workspace_billing` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`stripe_customer_id` text NOT NULL,
	`stripe_subscription_id` text,
	`subscription_status` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_billing_stripe_customer_id_unique` ON `workspace_billing` (`stripe_customer_id`);
