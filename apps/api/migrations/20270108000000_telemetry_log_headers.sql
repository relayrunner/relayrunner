-- Headers sent only with job logs, such as the one that names a dataset. Sealed like `headers`.
ALTER TABLE `telemetry_export` ADD `log_headers` text;--> statement-breakpoint
ALTER TABLE `telemetry_export` ADD `log_header_hints` text;
