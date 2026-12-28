-- When a canceled subscription stops, so the Plan page shows an end date only for a plan that ends.
ALTER TABLE `workspace_billing` ADD `cancels_at` integer;
