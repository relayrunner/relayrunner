import type { Client, Connection, FieldDef, QueryResult, Submittable } from "pg";

export type Query = { text: string; values: unknown[]; rowMode?: "array" };
type Row = Record<string, unknown>;

/** Postgres's answer to several statements, or the error that ended them. */
export type Answers = { results: QueryResult<Row>[]; error?: Error };

/**
 * Sends statements in one trip, where `client.query` takes a trip for each: Hyperdrive answers one
 * query before it takes the next. After an error Postgres skips the rest, so `results` stops there.
 */
export const inOneTrip = (client: Client, queries: Query[], parse: Parse) =>
  new Promise<Answers>((resolve) => void client.query(new Together(queries, parse, resolve)));

type Parse = (type: number, value: string) => unknown;

// What pg calls for its own queries, and for ones like this (pg-cursor is another).
class Together implements Submittable {
  private readonly results: QueryResult<Row>[] = [];
  private fields: FieldDef[] = [];
  private rows: unknown[] = [];
  private readonly queries: Query[];
  private readonly parse: Parse;
  /** pg wraps this for its `query_timeout`. */
  callback: (error: Error | null) => void;

  constructor(queries: Query[], parse: Parse, done: (answers: Answers) => void) {
    this.queries = queries;
    this.parse = parse;
    this.callback = (error) =>
      done({ results: this.results, ...(error && { error: withStack(error) }) });
  }

  submit(connection: Connection) {
    // The types say each takes a `more`, which pg dropped.
    const to = connection as unknown as Record<string, (message?: object) => void>;
    for (const { text, values } of this.queries) {
      to.parse!({ text });
      to.bind!({ values: values.map(toText) });
      to.describe!({ type: "P" });
      to.execute!({});
    }
    // Only now does Postgres answer, and until here an error skips what's left.
    to.sync!();
  }

  handleRowDescription({ fields }: { fields: FieldDef[] }) {
    this.fields = fields;
  }

  handleDataRow({ fields: texts }: { fields: (string | null)[] }) {
    const values = texts.map((text, at) =>
      text === null ? null : this.parse(this.fields[at]!.dataTypeID, text),
    );
    const asArray = this.queries[this.results.length]!.rowMode === "array";
    this.rows.push(
      asArray ? values : Object.fromEntries(this.fields.map(({ name }, at) => [name, values[at]])),
    );
  }

  // Such as "SELECT 3" or "INSERT 0 1": the last number is how many rows.
  handleCommandComplete({ text }: { text: string }) {
    const [command] = text.split(" ");
    const rowCount = Number(/ (\d+)$/.exec(text)?.[1] ?? 0);
    const { fields, rows } = this;
    this.results.push({ command: command!, rowCount, oid: 0, fields, rows: rows as Row[] });
    this.fields = [];
    this.rows = [];
  }

  handleEmptyQuery() {
    this.handleCommandComplete({ text: "" });
  }

  handleError(error: Error) {
    this.callback(error);
  }

  handleReadyForQuery() {
    this.callback(null);
  }
}

const toText = (value: unknown) =>
  value === null || value instanceof Uint8Array ? value : String(value);

// pg makes it while it reads the answer, so its own stack says nothing about who asked.
function withStack(error: Error) {
  Error.captureStackTrace(error);
  return error;
}
