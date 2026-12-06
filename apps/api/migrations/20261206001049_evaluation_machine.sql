ALTER TABLE `evaluation` ADD `machine_id` text REFERENCES machine(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `device_code` DROP COLUMN `oauth_client_id`;--> statement-breakpoint
ALTER TABLE `device_code` DROP COLUMN `resources`;