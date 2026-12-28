// bead's API with an organization key that only reads (https://docs.bead.run/api-reference/introduction).
// `organization:read` covers the GitHub connections and their jobs, `billing:read` the balance.
// Charges come for the whole organization, with no GitHub job on them, so a sync stores no rows.
import {
  type AdapterContext,
  type BillingAdapter,
  date,
  num,
  ProviderApiError,
  requestJson,
  text,
} from "./types.ts";

const BASE = "https://api.bead.run";

export interface BeadConnection {
  installationId: number;
  account: string;
  /** GitHub suspended the app there, so bead starts no runner. */
  suspended: boolean;
}

/** A label bead runs, the machine size behind it and what a minute on it costs. */
export interface BeadLabel {
  label: string;
  size: string;
  usdPerMinute: number;
}

export interface BeadBalance {
  /** Credit a runner can use now. */
  freeUsd: number;
  /** Credit set aside for what's running, which comes back unless it's used. */
  reservedUsd: number;
}

export interface BeadJob {
  /** Null when bead doesn't link the job. */
  runId: number | null;
  label: string;
  createdAt: Date;
  /** Still without a machine, so nothing is set aside for it yet. */
  waiting: boolean;
  /** Why it has no runner yet, when bead says. */
  reason: string | null;
}

// bead takes `Authorization` only for payments.
const get = <T>(ctx: AdapterContext, path: string) =>
  requestJson<T>(ctx, `${BASE}${path}`, { auth: { "x-api-key": ctx.token } });

export async function beadConnections(
  ctx: AdapterContext,
): Promise<{ connections: BeadConnection[]; labels: BeadLabel[] }> {
  const body = await get<{
    connections?: { installation_id?: unknown; account_login?: unknown; suspended?: unknown }[];
    labels?: { label?: unknown; size?: unknown; usd_per_minute?: unknown }[];
  }>(ctx, "/ci/github/connections");
  if (!Array.isArray(body.connections))
    throw new ProviderApiError("bead's answer had no GitHub connections");
  return {
    connections: body.connections.flatMap((each) => {
      const installationId = num(each.installation_id);
      const account = text(each.account_login);
      return installationId !== null && account
        ? [{ installationId, account, suspended: each.suspended === true }]
        : [];
    }),
    labels: (body.labels ?? []).flatMap((each) => {
      const label = text(each.label);
      const size = text(each.size);
      const usdPerMinute = num(each.usd_per_minute);
      return label && size && usdPerMinute !== null ? [{ label, size, usdPerMinute }] : [];
    }),
  };
}

export async function beadBalance(ctx: AdapterContext): Promise<BeadBalance> {
  const body = await get<{
    tier?: unknown;
    paid_available_usd?: unknown;
    promotional_available_usd?: unknown;
    reserved_usd?: unknown;
  }>(ctx, "/billing/balance");
  const paid = num(body.paid_available_usd);
  if (paid === null) throw new ProviderApiError("bead's answer had no balance");
  // The free trial's credit doesn't pay for runners until top-ups unlock it, and what's set aside
  // from it doesn't either (https://docs.bead.run/billing#free-trial).
  if (body.tier === "trial") return { freeUsd: paid, reservedUsd: 0 };
  return {
    freeUsd: paid + (num(body.promotional_available_usd) ?? 0),
    reservedUsd: num(body.reserved_usd) ?? 0,
  };
}

/** The machine sizes bead can't start right now. */
export async function beadFullSizes(ctx: AdapterContext): Promise<string[]> {
  const body = await get<{ sizes?: { id?: unknown; admission_available?: unknown }[] }>(
    ctx,
    "/pricing",
  );
  return (body.sizes ?? []).flatMap((size) => {
    const id = text(size.id);
    return id && size.admission_available === false ? [id] : [];
  });
}

/** The latest jobs, at most 100, that asked for a bead label on one GitHub installation. */
export async function beadJobs(ctx: AdapterContext, installationId: number): Promise<BeadJob[]> {
  const body = await get<{
    jobs?: {
      html_url?: unknown;
      label?: unknown;
      state?: unknown;
      machine_id?: unknown;
      reason?: unknown;
      created_at?: unknown;
    }[];
  }>(ctx, `/ci/github/jobs?installation_id=${installationId}`);
  if (!Array.isArray(body.jobs)) throw new ProviderApiError("bead's answer had no jobs");
  return body.jobs.flatMap((job) => {
    const label = text(job.label);
    const createdAt = date(job.created_at);
    if (!label || !createdAt) return [];
    return [
      {
        runId: num(/\/actions\/runs\/(\d+)/.exec(text(job.html_url) ?? "")?.[1]),
        label,
        createdAt,
        waiting: job.state === "queued" && !text(job.machine_id),
        reason: text(job.reason),
      },
    ];
  });
}

/** The connection for the workspace's GitHub account, which a bead organization can have beside others. */
export const beadConnectionFor = (connections: BeadConnection[], account: string | undefined) =>
  connections.find((each) => each.account.toLowerCase() === account?.toLowerCase());

export const bead: BillingAdapter = {
  async verify(ctx) {
    // Both scopes are read, so a key missing one is refused here rather than in the Router.
    const [{ connections }] = await Promise.all([beadConnections(ctx), beadBalance(ctx)]);
    const own = beadConnectionFor(connections, ctx.options.organization);
    // Null until GitHub is connected in bead, which can come after the key.
    return { accountName: (own ?? connections[0])?.account ?? null };
  },

  async usage() {
    return { jobs: [], days: [] };
  },
};
