-- The plan a provider says a connected account is on (Groundbox's "free"), for the Overview's
-- included minutes (src/reports/included-minutes.ts). A nullable ADD COLUMN rewrites no row; each
-- connection fills it the next time its account is read.
ALTER TABLE `provider_connection` ADD COLUMN `plan` text;
