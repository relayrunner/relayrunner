CREATE TABLE `agent_issuer` (
	`id` text PRIMARY KEY NOT NULL,
	`grant_id` text NOT NULL,
	`client_id` text NOT NULL,
	`issuer` text NOT NULL,
	`agent_ids` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`grant_id`) REFERENCES `agent_grant`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_issuer_grant_id_unique` ON `agent_issuer` (`grant_id`);--> statement-breakpoint
CREATE INDEX `agent_issuer_issuer_idx` ON `agent_issuer` (`issuer`);