ALTER TABLE `evaluation` ADD `machine_id` text REFERENCES machine(id) ON DELETE set null;
