-- Routing decisions counted per workspace and hour, so reports over days don't read each decision.
CREATE TABLE `route_decision_hour` (
	`workspace_id` text NOT NULL,
	`hour` integer NOT NULL,
	`step` text NOT NULL,
	`outcome` text NOT NULL,
	`reason` text NOT NULL,
	`decisions` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `hour`, `step`, `outcome`, `reason`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `route_decision_hour_hour_idx` ON `route_decision_hour` (`hour`);
--> statement-breakpoint
-- Which hours of it are built, for every workspace alike.
CREATE TABLE `route_decision_hour_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`built_from` integer NOT NULL,
	`built_through` integer NOT NULL
);
