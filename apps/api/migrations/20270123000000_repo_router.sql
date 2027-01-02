-- Turns each repository's own runner order into a router config, and links the repository to it.
-- Repositories of a workspace with the same order share one. repo_runner_order stays, for Workers from
-- before this, and for a repository whose config would take a name that's in use.
CREATE TABLE `repo_router` (
	`workspace_id` text NOT NULL,
	`repository_id` integer NOT NULL,
	`repository` text NOT NULL,
	`router` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `repository_id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- Named by what the order does with the steps that are on: self-hosted-only, blacksmith-backup (after
-- self-hosted), github-first, cloud-only (GitHub's and others', no self-hosted) or free-clouds (each
-- stops at a minutes limit).
INSERT INTO router_config (workspace_id, name, runner_order, updated_by, updated_at)
WITH orders AS (
	SELECT o.* FROM repo_runner_order o
	WHERE NOT EXISTS (
		SELECT 1 FROM repo_runner_order e
		WHERE e.workspace_id = o.workspace_id AND e.runner_order = o.runner_order
			AND e.repository_id < o.repository_id
	) AND NOT EXISTS (
		SELECT 1 FROM router_config c
		WHERE c.workspace_id = o.workspace_id AND c.runner_order = o.runner_order
	)
), steps AS (
	SELECT o.workspace_id, o.repository_id, cast(s.key AS bigint) AS position,
		json_extract(s.value, '$.key') AS provider,
		CASE WHEN json_extract(s.value, '$.limit') IS NULL THEN 0 ELSE 1 END AS limited,
		CASE WHEN json_extract(s.value, '$.spendLimit') IS NULL THEN 0 ELSE 1 END AS capped
	FROM orders o CROSS JOIN json_each(json_extract(o.runner_order, '$.steps')) s
	WHERE coalesce(cast(json_extract(s.value, '$.skipped') AS text), '0') NOT IN ('1', 'true')
), totals AS (
	SELECT workspace_id, repository_id, count(DISTINCT provider) AS providers,
		min(position) AS first_position, min(limited) AS limited, max(capped) AS capped,
		sum(CASE WHEN provider = 'machine' THEN 1 ELSE 0 END) AS machines,
		sum(CASE WHEN provider = 'github' THEN 1 ELSE 0 END) AS github,
		min(CASE WHEN provider NOT IN ('machine', 'github') THEN position END) AS cloud_position
	FROM steps GROUP BY workspace_id, repository_id
), named AS (
	SELECT t.workspace_id, t.repository_id, t.capped,
		CASE
			WHEN t.providers = 1 THEN replace(f.provider, 'machine', 'self-hosted') || '-only'
			WHEN f.provider = 'machine' AND t.machines > 1 THEN 'self-hosted-first'
			WHEN f.provider = 'machine' THEN coalesce(c.provider, 'github') || '-backup'
			WHEN t.machines = 0 AND t.github > 0 THEN 'cloud-only'
			WHEN t.machines = 0 AND t.limited = 1 THEN 'free-clouds'
			ELSE f.provider || '-first'
		END AS name
	FROM totals t
	JOIN steps f ON f.workspace_id = t.workspace_id AND f.repository_id = t.repository_id
		AND f.position = t.first_position
	LEFT JOIN steps c ON c.workspace_id = t.workspace_id AND c.repository_id = t.repository_id
		AND c.position = t.cloud_position
), numbered AS (
	SELECT n.*, row_number() OVER same AS number, min(n.capped) OVER (PARTITION BY n.workspace_id, n.name) AS all_capped
	FROM named n WINDOW same AS (PARTITION BY n.workspace_id, n.name ORDER BY n.capped, n.repository_id)
), chosen AS (
	SELECT workspace_id, repository_id, name || CASE
		WHEN number = 1 THEN ''
		WHEN number = 2 AND capped = 1 AND all_capped = 0 THEN '-capped'
		ELSE '-' || number
	END AS name FROM numbered
)
SELECT o.workspace_id, h.name, o.runner_order, o.updated_by, o.updated_at
FROM orders o JOIN chosen h ON h.workspace_id = o.workspace_id AND h.repository_id = o.repository_id
WHERE NOT EXISTS (
	SELECT 1 FROM router_alias a WHERE a.workspace_id = o.workspace_id AND a.name = h.name
)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO repo_router (workspace_id, repository_id, repository, router)
SELECT o.workspace_id, o.repository_id, o.repository, min(c.name)
FROM repo_runner_order o
JOIN router_config c ON c.workspace_id = o.workspace_id AND c.runner_order = o.runner_order
GROUP BY o.workspace_id, o.repository_id, o.repository;
