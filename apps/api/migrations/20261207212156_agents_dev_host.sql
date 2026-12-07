-- The MCP servers move to agents.relayrunner.dev, with agents.relayrunner.app kept as a fallback
-- (AGENTS_FALLBACK_ORIGIN). Better Auth only issues a token for a resource the client is linked
-- to, so link every client already linked to an .app server to its .dev twin. Clients saved before
-- the move (the CLI, connectors added at .app) can then ask for either host. The resource rows
-- are the ones Better Auth would seed on first use; it leaves existing rows alone.
INSERT OR IGNORE INTO `oauth_resource` (`id`, `identifier`, `name`, `created_at`, `updated_at`)
VALUES
	(lower(hex(randomblob(16))), 'https://agents.relayrunner.dev/mcp', 'https://agents.relayrunner.dev/mcp', unixepoch() * 1000, unixepoch() * 1000),
	(lower(hex(randomblob(16))), 'https://agents.relayrunner.dev/ops', 'https://agents.relayrunner.dev/ops', unixepoch() * 1000, unixepoch() * 1000);
--> statement-breakpoint
INSERT OR IGNORE INTO `oauth_client_resource` (`id`, `client_id`, `resource_id`, `created_at`)
SELECT lower(hex(randomblob(16))), `client_id`, replace(`resource_id`, 'https://agents.relayrunner.app/', 'https://agents.relayrunner.dev/'), unixepoch() * 1000
FROM `oauth_client_resource`
WHERE `resource_id` IN ('https://agents.relayrunner.app/mcp', 'https://agents.relayrunner.app/ops');
