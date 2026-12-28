import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { postgresMigrations } from "./postgres-migrations.ts";
import { migrationNames, postgresSchema } from "./postgres-schema.ts";

// The last one that makes a table again under its own name, which has to be written by hand.
const REBUILD = "20261223000000_provider_api_optional_base_url.sql";
const names = migrationNames();
const before = names.slice(0, names.indexOf(REBUILD) + 1);

// A migration that fails here needs a version for Postgres (docs/postgres.md).
it("gives a Postgres database the same tables as building it again", async () => {
  const built = await describeDatabase(Object.values(postgresSchema()).flat());
  const { foreignKeys: _, ...schema } = postgresSchema(before);
  const migrated = await describeDatabase([
    ...Object.values(schema).flat(),
    ...postgresMigrations(before).flatMap(({ statements }) => statements.map(({ sql }) => sql)),
    ...postgresSchema().foreignKeys,
  ]);
  expect(migrated).toEqual(built);
});

it("keeps the checks", () => {
  expect(postgresSchema().tables.join()).toContain(`check ("amount_micros" > 0)`);
});

it("refuses a migration it can't translate", () => {
  expect(() => postgresMigrations(before.slice(0, -1), before)).toThrow(
    `Write ${REBUILD} for Postgres too`,
  );
});

async function describeDatabase(statements: string[]) {
  const postgres = await PGlite.create();
  await postgres.exec(statements.join("\n;\n"));
  const lines = await postgres.query<{ line: string }>(`
    select concat_ws(' ', table_name, column_name, data_type, column_default, is_nullable, is_identity) as line
      from information_schema.columns where table_schema = 'public'
    union all select indexdef from pg_indexes where schemaname = 'public'
    union all select conrelid::regclass || ' ' || pg_get_constraintdef(oid) from pg_constraint
      where connamespace = 'public'::regnamespace
    order by 1`);
  await postgres.close();
  return lines.rows.map(({ line }) => line);
}
