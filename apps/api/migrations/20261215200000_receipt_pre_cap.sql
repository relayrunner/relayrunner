-- What a receipt's usage priced at before the charge was capped at the lease's hold or quoted rate
-- (src/durable-objects/provider-runner.ts tryReceipt). Null when no cap applied. A nullable ADD
-- COLUMN changes only the table definition; existing rows read null.
ALTER TABLE `receipt` ADD COLUMN `pre_cap_micros` integer;
