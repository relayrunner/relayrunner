-- Who sent each piece of feedback that came in as an email to the feedback inbox
-- (src/operator/email-feedback.ts).
CREATE TABLE `feedback_email` (
	`feedback_id` text PRIMARY KEY NOT NULL,
	`address` text NOT NULL,
	`name` text,
	`message_id` text,
	FOREIGN KEY (`feedback_id`) REFERENCES `feedback`(`id`) ON UPDATE no action ON DELETE cascade
);
