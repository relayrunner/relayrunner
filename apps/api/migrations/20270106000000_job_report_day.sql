-- Each finished UTC day of an installation's jobs as a heavy report's rows, so the report reads one row a day.
CREATE TABLE `job_report_day` (
	`installation_id` integer NOT NULL,
	`report` text NOT NULL,
	`day` integer NOT NULL,
	`version` integer NOT NULL,
	`rows` text,
	PRIMARY KEY(`installation_id`, `report`, `day`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
