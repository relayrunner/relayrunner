-- The size behind a runner label that doesn't say it, as a connected provider reports it (each
-- Namespace runner profile), so spend limits can price those jobs.
CREATE TABLE `provider_runner_shape` (
	`workspace_id` text NOT NULL,
	`provider` text NOT NULL,
	`label` text NOT NULL,
	`platform` text NOT NULL,
	`vcpus` real NOT NULL,
	`memory_gb` real NOT NULL,
	`synced_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `provider`, `label`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
