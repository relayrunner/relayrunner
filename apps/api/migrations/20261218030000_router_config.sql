-- Router configs a workspace keeps by name, which a relay asks for with `router: <name>`, and the
-- config each pick asked for.
CREATE TABLE `router_config` (
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`runner_order` text NOT NULL,
	`updated_by` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `name`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
ALTER TABLE `route_decision` ADD `router` text;
