-- Leases from before lease_price: link each mock lease to the mock's price-file row for its rate as
-- it was when they were made (relayrunner/mock-provider src/rates.ts), so they settle at the price
-- they were charged at. Leases that already have a link, or no rate (refused), are left alone.
INSERT OR IGNORE INTO `price_row` (`id`, `provider`, `rate`, `item`, `basis`, `unit`, `price_usd`, `minimum_seconds`, `increment_seconds`, `effective_from`, `entry`, `first_seen_at`) VALUES
  ('prw_backfill_mock-2vcpu-linux', 'mock', 'mock-2vcpu-linux', 'machine', 'fixed', 'machine_hour', '0.216', 60, 1, NULL,
   '{"rate":"mock-2vcpu-linux","item":"machine","basis":"fixed","unit":"machine_hour","price_usd":"0.216","shape":{"os":"linux","arch":"x64","cpus":2,"memory_gib":8},"minimum_seconds":60,"increment_seconds":1}', 0),
  ('prw_backfill_mock-4vcpu-linux', 'mock', 'mock-4vcpu-linux', 'machine', 'fixed', 'machine_hour', '0.396', 60, 1, NULL,
   '{"rate":"mock-4vcpu-linux","item":"machine","basis":"fixed","unit":"machine_hour","price_usd":"0.396","shape":{"os":"linux","arch":"x64","cpus":4,"memory_gib":12},"minimum_seconds":60,"increment_seconds":1}', 0);
--> statement-breakpoint
INSERT INTO `lease_price` (`request_id`, `item`, `price_row_id`)
  SELECT `request_id`, 'machine', 'prw_backfill_' || `rate` FROM `runner_request`
  WHERE `provider` = 'mock' AND `rate` IN ('mock-2vcpu-linux', 'mock-4vcpu-linux')
    AND NOT EXISTS (
      SELECT 1 FROM `lease_price` WHERE `lease_price`.`request_id` = `runner_request`.`request_id` AND `lease_price`.`item` = 'machine'
    );
