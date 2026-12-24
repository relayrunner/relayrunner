// Settings → Telemetry: where a workspace sends its traces. Header values go in encrypted and never
// come back out (src/providers/connections/provider-tokens.ts); the dashboard sees each header's name and last four
// characters, and leaves a value blank to keep the saved one. A header saved as not secret, such as
// a dataset name, also keeps a copy of its value in its hint, which any member can read.
import { eq } from "drizzle-orm";
import type { JobLogChoice } from "@relayrunner/activity";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { sealToken, tokenHint } from "../providers/connections/provider-tokens.ts";
import { sendSpans } from "./export.ts";
import {
  type DestinationChange,
  destinationChanges,
  exportingInstallations,
  exportRow,
  type ExportStatusView,
  HEADERS_PURPOSE,
  headersForLogs,
  LOG_HEADERS_PURPOSE,
  NO_STATUS,
  openHeaders,
  openLogHeaders,
  recordSend,
  RESET_STATUS,
  type SendResult,
  statusView,
} from "./otlp.ts";
import { testLogs } from "./logs.ts";
import { testSpans } from "./spans.ts";

export const DEFAULT_SERVICE_NAME = "github-actions";

// A secret shorter than this gets no hint.
const HINTED_LENGTH = 8;

// `logs`: which finished jobs' logs go out too. `logHeaders`: the headers only they get.
export interface TelemetryView extends ExportStatusView {
  configured: boolean;
  endpoint: string;
  headers: schema.HeaderHint[];
  logHeaders: schema.HeaderHint[];
  serviceName: string;
  enabled: boolean;
}

type Row = typeof schema.telemetryExport.$inferSelect;

const NOT_CONFIGURED: TelemetryView = {
  ...NO_STATUS,
  configured: false,
  endpoint: "",
  headers: [],
  logHeaders: [],
  serviceName: DEFAULT_SERVICE_NAME,
  enabled: false,
};

function present(row: Row | undefined): TelemetryView {
  if (!row) return NOT_CONFIGURED;
  return {
    ...statusView(row),
    configured: true,
    endpoint: row.endpoint,
    headers: row.headerHints,
    logHeaders: row.logHeaderHints ?? [],
    serviceName: row.serviceName,
    enabled: row.enabled,
  };
}

const load = exportRow;

export async function telemetryView(db: Db, workspaceId: string) {
  return present(await load(db, workspaceId));
}

/**
 * Why an endpoint can't be used, or null when it can: https only, a host name rather than an IP,
 * no credentials in the URL, and not RelayRunner itself.
 */
export function endpointProblem(endpoint: string, credentials = "in a header"): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "Enter a full URL, like https://api.honeycomb.io";
  }
  if (url.protocol !== "https:") return "The endpoint must use https";
  if (url.username || url.password) return `Put credentials ${credentials}, not the URL`;
  // "localhost." is localhost.
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) return "Use a host name, not an IP address";
  if (host === "localhost" || host.endsWith(".local") || !host.includes("."))
    return "The endpoint must be reachable on the internet";
  if (["relayrunner.app", "relayrunner.dev"].some((d) => host === d || host.endsWith(`.${d}`)))
    return "The endpoint can't be RelayRunner itself";
  if (url.search || url.hash) return "Leave the query string out of the endpoint";
  return null;
}

// A header without a value keeps the value saved under that name. `secret` left out means yes, or
// whatever a kept value already is.
type HeaderInput = { name: string; value?: string; secret?: boolean };

export interface SaveInput {
  endpoint: string;
  headers: HeaderInput[];
  // Sent only with job logs, on top of `headers` or in place of the one with the same name. Left
  // out, the saved ones stay.
  logHeaders?: HeaderInput[];
  serviceName: string;
  enabled: boolean;
  // Left out, the saved choice stays (off for a new export).
  logs?: JobLogChoice;
}

export type SaveResult =
  // `previousLogs` and `changes`: the logs choice before this save, and whether it moved the
  // endpoint or changed its headers, for Activity.
  | { ok: true; telemetry: TelemetryView; previousLogs: JobLogChoice; changes: DestinationChange[] }
  | {
      ok: false;
      error: "TELEMETRY_ENDPOINT_INVALID" | "TELEMETRY_HEADER_MISSING";
      message: string;
    };

/**
 * The headers a save asks for and what to show of them, with saved values filled in, or why the
 * first one that can't be saved needs its value. A saved secret only becomes readable when its
 * value is entered again, so nobody can use the switch to reveal one.
 */
function fillHeaders(
  input: HeaderInput[],
  saved: Record<string, string>,
  savedHints: schema.HeaderHint[],
) {
  const headers: Record<string, string> = {};
  const hints: schema.HeaderHint[] = [];
  for (const { name, value, secret } of input) {
    const kept = value || saved[name];
    if (!kept) return { missing: name, reveals: false };
    const readable = !value && savedHints.some((h) => h.name === name && h.value !== undefined);
    const show = !(secret ?? !readable);
    if (show && !value && !readable) return { missing: name, reveals: true };
    headers[name] = kept;
    // The last four characters of a short secret would be most of it.
    const hint = show || kept.length >= HINTED_LENGTH ? tokenHint(kept) : "";
    hints.push({ name, hint, ...(show && { value: kept }) });
  }
  return { headers, hints };
}

/** Headers as one string to compare: names, values and which are readable, in any order. */
const headersKey = (headers: Record<string, string>, hints: schema.HeaderHint[]) =>
  JSON.stringify(hints.map(({ name, value }) => [name, headers[name], value !== undefined]).sort());

/** Save (or replace) the workspace's export. Throws TokenKeyError when headers can't be sealed. */
export async function saveTelemetry(
  env: Env,
  db: Db,
  workspaceId: string,
  userId: string,
  input: SaveInput,
): Promise<SaveResult> {
  const endpoint = input.endpoint.trim().replace(/\/+$/, "");
  const problem = endpointProblem(endpoint);
  if (problem) return { ok: false, error: "TELEMETRY_ENDPOINT_INVALID", message: problem };
  const existing = await load(db, workspaceId);
  const [saved, savedForLogs] = existing
    ? await Promise.all([openHeaders(env, existing), openLogHeaders(env, existing)])
    : [{}, {}];
  // A saved value only stays for the host it was entered for. Moving the endpoint means entering
  // each header again, so a secret nobody can read back can't be sent somewhere new.
  const moved = !!existing && new URL(existing.endpoint).origin !== new URL(endpoint).origin;
  const missing = (name: string, reveals: boolean): SaveResult => ({
    ok: false,
    error: "TELEMETRY_HEADER_MISSING",
    message: moved
      ? `The endpoint changed: enter the value for ${name} again.`
      : reveals
        ? `Enter the value for ${name} again to stop keeping it secret.`
        : `Enter a value for ${name}.`,
  });
  const savedHints = existing?.headerHints ?? [];
  const savedLogHints = existing?.logHeaderHints ?? [];
  const shared = fillHeaders(input.headers, moved ? {} : saved, savedHints);
  if (!shared.headers) return missing(shared.missing, shared.reveals);
  const forLogs = fillHeaders(
    input.logHeaders ?? Object.keys(savedForLogs).map((name) => ({ name })),
    moved ? {} : savedForLogs,
    savedLogHints,
  );
  if (!forLogs.headers) return missing(`${forLogs.missing} for job logs`, forLogs.reveals);
  const { headers } = shared;
  const logHeaders = Object.keys(forLogs.headers).length ? forLogs.headers : null;
  const changes = destinationChanges(
    existing
      ? {
          place: existing.endpoint,
          key: headersKey(saved, savedHints) + headersKey(savedForLogs, savedLogHints),
        }
      : null,
    {
      place: endpoint,
      key: headersKey(headers, shared.hints) + headersKey(forLogs.headers, forLogs.hints),
    },
  );
  const values = {
    endpoint,
    headers: await sealToken(env, workspaceId, HEADERS_PURPOSE, JSON.stringify(headers)),
    headerHints: shared.hints,
    logHeaders:
      logHeaders &&
      (await sealToken(env, workspaceId, LOG_HEADERS_PURPOSE, JSON.stringify(logHeaders))),
    logHeaderHints: logHeaders && forLogs.hints,
    serviceName: input.serviceName.trim() || DEFAULT_SERVICE_NAME,
    enabled: input.enabled,
    logs: input.logs ?? existing?.logs ?? "off",
    ...RESET_STATUS,
  };
  await db
    .insert(schema.telemetryExport)
    .values({ workspaceId, createdBy: userId, ...values })
    .onConflictDoUpdate({ target: schema.telemetryExport.workspaceId, set: values });
  exportingInstallations.forget();
  return {
    ok: true,
    telemetry: await telemetryView(db, workspaceId),
    previousLogs: existing?.logs ?? "off",
    changes,
  };
}

/** Remove the workspace's export. Answers the logs choice it had, for Activity. */
export async function deleteTelemetry(db: Db, workspaceId: string) {
  const [removed] = await db
    .delete(schema.telemetryExport)
    .where(eq(schema.telemetryExport.workspaceId, workspaceId))
    .returning({ logs: schema.telemetryExport.logs });
  exportingInstallations.forget();
  return { telemetry: NOT_CONFIGURED, previousLogs: removed?.logs ?? "off" };
}

/**
 * Send a small test trace with the saved settings, and a test log when logs are on, and record how
 * it went. Null when unset.
 */
export async function testTelemetry(
  env: Env,
  db: Db,
  workspaceId: string,
  fetcher: typeof fetch = fetch,
): Promise<{ sent: SendResult; telemetry: TelemetryView } | null> {
  const row = await load(db, workspaceId);
  if (!row) return null;
  let sent = await sendSpans(
    row,
    await openHeaders(env, row),
    [{ resource: { "relayrunner.test": true }, spans: await testSpans() }],
    fetcher,
  );
  if (sent.ok && row.logs !== "off")
    sent = await testLogs(row, await headersForLogs(env, row), fetcher);
  // A test that works also brings a paused export's status back; it doesn't turn it on.
  await recordSend(db, workspaceId, sent, schema.telemetryExport);
  return { sent, telemetry: await telemetryView(db, workspaceId) };
}
