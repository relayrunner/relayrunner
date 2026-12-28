-- Where a workspace posts its alerts besides email: a Telegram chat, or a Slack or Discord channel
-- (src/alerts/chat-channels.ts).
CREATE TABLE `chat_channel` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`target` text NOT NULL,
	`hint` text NOT NULL,
	`alerts` text NOT NULL,
	`created_by` text,
	`last_sent_at` integer,
	`error` text,
	`failing_since` integer,
	`paused_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `chat_channel_workspace_idx` ON `chat_channel` (`workspace_id`);
