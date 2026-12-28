CREATE TABLE `chat_failed_job` (
	`channel_id` text NOT NULL,
	`job_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`channel_id`, `job_id`),
	FOREIGN KEY (`channel_id`) REFERENCES `chat_channel`(`id`) ON UPDATE no action ON DELETE cascade
);
