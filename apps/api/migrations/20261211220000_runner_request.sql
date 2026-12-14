CREATE TABLE `runner_request` (
	`request_id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`workspace_id` text NOT NULL,
	`repository_id` integer NOT NULL,
	`repo` text NOT NULL,
	`run_id` integer NOT NULL,
	`run_attempt` integer NOT NULL,
	`label` text NOT NULL,
	`github_runner_id` integer,
	`job_id` integer,
	`cpus` integer NOT NULL,
	`memory_gb` integer NOT NULL,
	`max_runtime_seconds` integer NOT NULL,
	`customer` text NOT NULL,
	`state` text NOT NULL,
	`refusal` text,
	`rate` text,
	`cancel_reason` text,
	`cancelled_at` integer,
	`usage` text,
	`requested_at` integer NOT NULL,
	`answered_at` integer,
	`online_at` integer,
	`ended_at` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `runner_request_workspace_idx` ON `runner_request` (`workspace_id`,`requested_at`);--> statement-breakpoint
CREATE INDEX `runner_request_provider_idx` ON `runner_request` (`provider`,`requested_at`);--> statement-breakpoint
CREATE INDEX `runner_request_label_idx` ON `runner_request` (`label`);
