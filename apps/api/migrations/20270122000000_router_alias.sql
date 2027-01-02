-- The names a router config had before it was renamed. Relays that still ask for one get the config it
-- is now.
CREATE TABLE `router_alias` (
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`router` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `name`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
