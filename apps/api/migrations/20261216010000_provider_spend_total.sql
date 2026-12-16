-- Every dollar a GitHub account has spent on each priced provider, for spend limits set as a
-- one-time limit (src/providers/prices/provider-spend.ts). Starts from what provider_spend_month
-- still holds. reset_micros is the total when someone last reset the limit: the spend that counts is
-- usd_micros minus reset_micros.
CREATE TABLE `provider_spend_total` (
	`installation_id` integer NOT NULL,
	`provider` text NOT NULL,
	`usd_micros` integer DEFAULT 0 NOT NULL,
	`reset_micros` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`installation_id`, `provider`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `provider_spend_total` (`installation_id`, `provider`, `usd_micros`)
SELECT `installation_id`, `provider`, sum(`usd_micros`)
FROM `provider_spend_month`
GROUP BY `installation_id`, `provider`;
