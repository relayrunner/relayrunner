CREATE TABLE `ops_event_subscription` (
	`id` text PRIMARY KEY NOT NULL,
	`operator_id` text NOT NULL,
	`name` text NOT NULL,
	`arguments` text NOT NULL,
	`url` text NOT NULL,
	`secret` text NOT NULL,
	`cursor` text NOT NULL,
	`refresh_before` integer NOT NULL,
	`verified_at` integer,
	`last_delivery_at` integer,
	`last_error` text,
	`failed_since` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`operator_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ops_event_subscription_name_idx` ON `ops_event_subscription` (`name`,`refresh_before`);--> statement-breakpoint
CREATE INDEX `ops_event_subscription_operator_idx` ON `ops_event_subscription` (`operator_id`,`url`);
