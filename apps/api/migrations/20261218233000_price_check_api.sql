-- The Provider API facts (`api` block) of each provider's last read version 2 price file, stored by
-- the daily check so usage settlement reads them here rather than fetching the file.
ALTER TABLE `price_check` ADD `api` text;
