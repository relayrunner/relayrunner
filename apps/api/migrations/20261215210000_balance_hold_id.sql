-- A hold keeps the id it was placed under (hold_id), and links the lease it pays for through
-- request_id once one exists (src/holds.ts). Before, a queue-time route's hold was re-keyed from
-- `route:<label>` to the request id when its job queued. Rebuilds the small balance_hold table:
-- existing rows keep their key as hold_id; a route hold not yet moved has no request, every other
-- hold's key was already its request id.
CREATE TABLE `balance_hold_new` (
	`hold_id` text PRIMARY KEY NOT NULL,
	`request_id` text,
	`workspace_id` text NOT NULL,
	`provider` text NOT NULL,
	`label` text NOT NULL,
	`amount_micros` integer NOT NULL CHECK (`amount_micros` >= 0),
	`state` text NOT NULL CHECK (`state` IN ('active', 'settled', 'released')),
	`created_at` integer NOT NULL,
	`closed_at` integer
);
--> statement-breakpoint
INSERT INTO `balance_hold_new`
	(`hold_id`, `request_id`, `workspace_id`, `provider`, `label`, `amount_micros`, `state`, `created_at`, `closed_at`)
SELECT `request_id`, CASE WHEN `request_id` LIKE 'route:%' THEN NULL ELSE `request_id` END,
	`workspace_id`, `provider`, `label`, `amount_micros`, `state`, `created_at`, `closed_at`
FROM `balance_hold`;
--> statement-breakpoint
DROP TABLE `balance_hold`;
--> statement-breakpoint
ALTER TABLE `balance_hold_new` RENAME TO `balance_hold`;
--> statement-breakpoint
CREATE INDEX `balance_hold_workspace_id_state_idx` ON `balance_hold` (`workspace_id`,`state`);
--> statement-breakpoint
CREATE INDEX `balance_hold_state_created_at_idx` ON `balance_hold` (`state`,`created_at`);
--> statement-breakpoint
CREATE INDEX `balance_hold_request_id_idx` ON `balance_hold` (`request_id`);
