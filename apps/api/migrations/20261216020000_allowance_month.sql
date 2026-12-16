-- Included minutes per GitHub account, UTC month and provider (src/ingest/allowances.ts). A new,
-- empty table: filled as jobs finish from now on.
CREATE TABLE `allowance_month` (
	`installation_id` integer NOT NULL,
	`month` integer NOT NULL,
	`provider` text NOT NULL,
	`gross_micros` integer DEFAULT 0 NOT NULL,
	`allowance_micros` integer,
	PRIMARY KEY(`installation_id`, `month`, `provider`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `allowance_month_month_idx` ON `allowance_month` (`month`);
