/**
 * SQLite functions the app's queries call, for Postgres to have too. They answer as SQLite's do,
 * except that a value read out of JSON is always text: cast it before comparing it with a number.
 *
 * The ones an aggregate calls for each row are plpgsql. Postgres can't inline those, and a SQL
 * function then runs as a query of its own: four times slower, and PlanetScale records every one.
 */
export const SQLITE_FUNCTIONS = [
  // JSON
  `create function json_array_length(text) returns bigint language sql immutable as $$
    select case when json_typeof($1::json) = 'array' then json_array_length($1::json) else 0 end $$`,
  `create function json_extract(text, text) returns text language sql immutable as $$
    select jsonb_path_query_first($1::jsonb, $2::jsonpath) #>> '{}' $$`,
  `create function json_each(text) returns table (key text, value text) language sql immutable as $$
    select (at - 1)::text, item #>> '{}' from jsonb_array_elements(
      case when jsonb_typeof($1::jsonb) = 'array' then $1::jsonb else '[]' end
    ) with ordinality as items (item, at)
    union all
    select name, item #>> '{}' from jsonb_each(
      case when jsonb_typeof($1::jsonb) = 'object' then $1::jsonb else '{}' end
    ) as fields (name, item) $$`,
  `create function json_item(text, integer) returns text language sql immutable as $$
    select $1::jsonb ->> $2 $$`,
  `create function json_item(text, text) returns text language sql immutable as $$
    select $1::jsonb ->> $2 $$`,
  "create operator ->> (leftarg = text, rightarg = integer, function = json_item)",
  "create operator ->> (leftarg = text, rightarg = text, function = json_item)",
  `create function json_group_array_add(jsonb, anyelement) returns jsonb language plpgsql immutable as $$
    begin return $1 || jsonb_build_array($2); end $$`,
  `create function json_group_array_done(jsonb) returns text language sql immutable as $$
    select replace($1::text, ', ', ',') $$`,
  `create aggregate json_group_array(anyelement) (
    sfunc = json_group_array_add, stype = jsonb, initcond = '[]', finalfunc = json_group_array_done)`,

  `create function json_set(text, variadic text[]) returns text language plpgsql immutable as $$
    declare done jsonb := $1::jsonb;
    begin
      for i in 1 .. cardinality($2) by 2 loop
        done := jsonb_set(done, string_to_array(substr($2[i], 3), '.'), to_jsonb($2[i + 1]));
      end loop;
      return done::text;
    end $$`,

  // Text
  `create function group_concat_add(text, text) returns text language plpgsql immutable as $$
    begin
      return case when $1 is null then $2 when $2 is null then $1 else $1 || ',' || $2 end;
    end $$`,
  "create aggregate group_concat(text) (sfunc = group_concat_add, stype = text)",
  `create function instr(text, text) returns integer language sql immutable as $$
    select position($2 in $1) $$`,
  `create function hex(bytea) returns text language sql immutable as $$
    select upper(encode($1, 'hex')) $$`,
  // gen_random_uuid() is the only random source every Postgres has. Two make 16 random bytes or more.
  `create function randomblob(integer) returns bytea language sql volatile as $$
    select substring(sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())) for $1) $$`,

  // max(a, b) and min(a, b) are null when either is, unlike greatest and least.
  `create function max(bigint, bigint) returns bigint language sql immutable as $$
    select case when $1 is not null and $2 is not null then greatest($1, $2) end $$`,
  `create function min(bigint, bigint) returns bigint language sql immutable as $$
    select case when $1 is not null and $2 is not null then least($1, $2) end $$`,

  // Adding up a condition counts the rows it holds for.
  `create function sum_add(bigint, boolean) returns bigint language plpgsql immutable as $$
    begin return case when $2 is null then $1 else coalesce($1, 0) + $2::integer end; end $$`,
  "create aggregate sum(boolean) (sfunc = sum_add, stype = bigint)",
  "create aggregate max(boolean) (sfunc = boolor_statefunc, stype = boolean)",
];
