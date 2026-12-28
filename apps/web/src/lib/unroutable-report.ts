// Why jobs couldn't route over a window (GET /api/workspaces/:id/unroutable), for the Router page
// and the Overview's warning. The words for each reason are in lib/unroutable.ts.
import type { UnroutableReport } from "@relayrunner/api-types";
import { api } from "@/lib/api";

/** The days the Router page looks back over. */
export const UNROUTABLE_DAYS = 7;

export const getUnroutable = (workspaceId: string, from: number, to: number) =>
  api<UnroutableReport>(
    `/workspaces/${encodeURIComponent(workspaceId)}/unroutable?from=${from}&to=${to}`,
  );
