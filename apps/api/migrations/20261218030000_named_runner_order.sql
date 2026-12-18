-- Runner orders a workspace keeps by name, which a relay asks for with `order: <name>`, and the
-- name each pick asked for.
CREATE TABLE `named_runner_order` (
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
ALTER TABLE `route_decision` ADD `order_name` text;
