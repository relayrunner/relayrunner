-- The Slack message each piece of feedback was posted as by the RelayRunner Ops bot, so a ✅ on it
-- can mark the feedback addressed (src/operator/slack-feedback.ts).
CREATE TABLE `feedback_slack_message` (
	`feedback_id` text PRIMARY KEY NOT NULL,
	`channel` text NOT NULL,
	`ts` text NOT NULL,
	FOREIGN KEY (`feedback_id`) REFERENCES `feedback`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `feedback_slack_message_ts_idx` ON `feedback_slack_message` (`channel`,`ts`);
