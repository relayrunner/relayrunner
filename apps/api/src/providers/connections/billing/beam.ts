// Beam's REST API with a workspace API key (https://docs.beam.cloud/v2/reference/platform-api).
// The workspace's limits and running containers are documented; the GitHub Runners routes are the
// ones Beam's own dashboard reads. Credit is only in the `whoami` tool of Beam's MCP server, which
// answers a single call without a session. Nothing says what a job cost, so a sync stores no rows.
import {
  type AdapterContext,
  type BillingAdapter,
  date,
  num,
  ProviderApiError,
  requestJson,
  text,
} from "./types.ts";

const BASE = "https://app.beam.cloud/api/v1";

// The most Beam returns at once, newest first.
const JOBS = 200;

export interface BeamJob {
  runId: number;
  label: string;
  createdAt: Date;
  done: boolean;
}

export interface BeamRunners {
  /** The GitHub account the workspace's runners are for, or null before one is connected. */
  account: string | null;
  paused: boolean;
  /** Runners in use, with the ones still starting or waiting, and the most there can be. */
  running: number | null;
  limit: number | null;
}

interface RawJobs {
  data?: {
    run_id?: unknown;
    label?: unknown;
    status?: unknown;
    created_at?: unknown;
  }[];
}

/** The id of the workspace the key belongs to. A key Beam refuses throws ProviderAuthError. */
export async function beamWorkspace(ctx: AdapterContext): Promise<string> {
  const body = await requestJson<{ external_id?: unknown }>(ctx, `${BASE}/workspace/current`);
  const id = text(body.external_id);
  if (!id) throw new ProviderApiError("Beam didn't say which workspace the key is for");
  return id;
}

export async function beamRunners(ctx: AdapterContext, workspace: string): Promise<BeamRunners> {
  const body = await requestJson<{
    installation?: { account?: unknown; paused?: unknown } | null;
    runners?: { running?: unknown; limit?: unknown };
  }>(ctx, `${BASE}/vm/github-runners/${encodeURIComponent(workspace)}`);
  return {
    account: text(body.installation?.account),
    paused: body.installation?.paused === true,
    running: num(body.runners?.running),
    limit: num(body.runners?.limit),
  };
}

/** The workspace's latest runner jobs. */
export async function beamJobs(ctx: AdapterContext, workspace: string): Promise<BeamJob[]> {
  const body = await requestJson<RawJobs>(
    ctx,
    `${BASE}/vm/github-runners/${encodeURIComponent(workspace)}/jobs?limit=${JOBS}`,
  );
  if (!Array.isArray(body.data)) throw new ProviderApiError("Beam's answer had no jobs");
  return body.data.flatMap((job) => {
    const runId = num(job.run_id);
    const label = text(job.label);
    const createdAt = date(job.created_at);
    if (runId === null || !label || !createdAt) return [];
    return [
      {
        runId,
        label,
        createdAt,
        done: job.status === "completed",
      },
    ];
  });
}

/** The vCPUs the workspace may use at once, or null when Beam doesn't say. */
export async function beamVcpuLimit(
  ctx: AdapterContext,
  workspace: string,
): Promise<number | null> {
  const body = await requestJson<{ cpu_millicore_limit?: unknown }>(
    ctx,
    `${BASE}/workspace/${encodeURIComponent(workspace)}/limits`,
  );
  const millicores = num(body.cpu_millicore_limit);
  return millicores === null ? null : millicores / 1000;
}

/** The vCPUs of each container the workspace has running, runners or not: all of them count. */
export async function beamContainers(ctx: AdapterContext, workspace: string): Promise<number[]> {
  const body = await requestJson<{ status?: unknown; cpu?: unknown; reserved_cpu?: unknown }[]>(
    ctx,
    `${BASE}/container/${encodeURIComponent(workspace)}`,
  );
  if (!Array.isArray(body)) throw new ProviderApiError("Beam's answer had no containers");
  return body
    .filter(({ status }) => status === "RUNNING")
    .map(({ reserved_cpu, cpu }) => (num(reserved_cpu) ?? num(cpu) ?? 0) / 1000);
}

/** Whether the workspace is out of credit, or null when Beam doesn't say. */
export async function beamOutOfCredit(ctx: AdapterContext): Promise<boolean | null> {
  const body = await requestJson<{
    result?: { structuredContent?: { credit?: { ok?: unknown } } };
  }>(ctx, `${BASE}/mcp?readonly=true`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // The MCP transport refuses a request that doesn't take both.
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "whoami", arguments: {} },
    }),
  });
  const ok = body.result?.structuredContent?.credit?.ok;
  return typeof ok === "boolean" ? !ok : null;
}

export const beam: BillingAdapter = {
  async verify(ctx) {
    const workspace = await beamWorkspace(ctx);
    // Null until GitHub is connected in Beam, which can come after the key.
    return { accountName: (await beamRunners(ctx, workspace)).account };
  },

  async usage() {
    return { jobs: [], days: [] };
  },
};
