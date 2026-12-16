-- The first job cost estimate (src/ingest/job-cost.ts) counted every GitHub-hosted job in a public
-- repo as free, larger runners and unknown labels included. GitHub only gives standard runners
-- away. Rows it wrote that way for anything but one standard label lose their estimate, so the
-- cost_day rollup never keeps a wrong $0; jobs from now on are estimated by the new rule.
-- D1 caps LIKE/GLOB patterns at 50 bytes, so each pattern stays short.
UPDATE `job_timing`
SET `usage_type` = NULL, `provider` = NULL, `cost_micros` = NULL, `cost_basis` = NULL
WHERE `usage_type` = 3 AND `cost_basis` = 5 AND NOT (
  json_valid(`labels`) AND json_array_length(`labels`) = 1
  AND lower(json_extract(`labels`, '$[0]')) NOT LIKE '%large'
  AND (
    lower(json_extract(`labels`, '$[0]')) IN ('ubuntu-latest', 'ubuntu-slim', 'windows-latest', 'windows-11-arm', 'macos-latest')
    OR lower(json_extract(`labels`, '$[0]')) GLOB 'ubuntu-[0-9][0-9].[0-9][0-9]'
    OR lower(json_extract(`labels`, '$[0]')) GLOB 'ubuntu-[0-9][0-9].[0-9][0-9]-arm'
    OR lower(json_extract(`labels`, '$[0]')) GLOB 'windows-[0-9][0-9][0-9][0-9]'
    OR (
      lower(json_extract(`labels`, '$[0]')) GLOB 'windows-[0-9][0-9][0-9][0-9]-vs*'
      AND substr(json_extract(`labels`, '$[0]'), 16) GLOB '[0-9][0-9][0-9][0-9]'
    )
    OR lower(json_extract(`labels`, '$[0]')) GLOB 'windows-11-vs[0-9][0-9][0-9][0-9]-arm'
    OR lower(json_extract(`labels`, '$[0]')) GLOB 'macos-[0-9]*'
    OR lower(json_extract(`labels`, '$[0]')) GLOB 'xcode-[0-9]*'
  )
);
