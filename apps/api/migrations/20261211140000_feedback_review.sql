CREATE TABLE `feedback_review` (
	`feedback_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`note` text,
	`operator_id` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`feedback_id`) REFERENCES `feedback`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`operator_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `feedback_created_at_idx` ON `feedback` (`created_at`);--> statement-breakpoint
CREATE INDEX `feedback_workspace_id_created_at_idx` ON `feedback` (`workspace_id`,`created_at`);
