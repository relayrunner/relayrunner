-- Operator-recorded runner prices (provider_price) priced nothing since prices moved to our copy in
-- the catalog (providers/catalog/<id>/prices.json), changed only by pull request. Its last 13 rows
-- (12 Groundbox, matching our copy, and one Depot macOS) are recorded in the pull request that
-- dropped it.
DROP TABLE `provider_price`;
