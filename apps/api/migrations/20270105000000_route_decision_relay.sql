-- Which relay each Router decision was for, so the job estimates can tell a run's relays apart.
CREATE TABLE `route_decision_relay` (
	`decision_id` integer PRIMARY KEY NOT NULL,
	`job` text NOT NULL,
	FOREIGN KEY (`decision_id`) REFERENCES `route_decision`(`id`) ON UPDATE no action ON DELETE cascade
);
