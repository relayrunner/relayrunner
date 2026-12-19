ALTER TABLE `github_installation` ADD `repos_synced_at` integer;--> statement-breakpoint
ALTER TABLE `github_repository` ADD `pushed_at` integer;--> statement-breakpoint
ALTER TABLE `github_repository` ADD `archived` integer;--> statement-breakpoint
ALTER TABLE `github_repository` ADD `fork` integer;
