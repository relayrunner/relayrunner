# Review instructions

A serious bug here is one that shows one workspace's data to another, sends a job to a runner it shouldn't use (or to no runner at all), breaks a D1 migration when it applies on merge, or puts personal details, account names or competitor names into public text. Always mark these Important.

- Back every claim about behavior with a file and line.
- When a bug follows a pattern, say so and name the other places it appears.
- A new or changed query needs its plan checked on production (`explain`, see the verify skill), above all one that takes a long list of ids or joins big tables.
- Merging to `main` deploys the Workers and applies the migrations to Postgres and D1, in no fixed order. Code that reads a new table has to cope with the table not existing yet, and the table belongs in `apps/api/src/db/table-kinds.ts`.
- New API failures use a code from `@relayrunner/errors`, not a string.
- A change to a CLI command, the relay version or the MCP tools updates the matching skill in `skills/` and the plugin copy.
- Skip `pnpm-lock.yaml`, generated files, the vendored skills in `.agents/skills/security-audit`, and anything `pnpm check` already enforces.
- Style, naming and wording are Nits. Report five at most.
