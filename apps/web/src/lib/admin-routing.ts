import { api } from "@/lib/api";
import type {
  ReasonCount,
  RoutingBucket,
  RoutingHealth,
  RoutingRange,
  RoutingWorkspace,
} from "@relayrunner/api-types";
export type { ReasonCount, RoutingBucket, RoutingHealth, RoutingRange, RoutingWorkspace };
/** Routing health across workspaces, for Admin › Routing (apps/api/src/operator/admin-routing.ts). */

export const ROUTING_RANGES: RoutingRange[] = ["24h", "7d"];

export function getRoutingHealth(range: RoutingRange) {
  return api<RoutingHealth>(`/admin/routing?range=${range}`);
}

// A wait at or above this is worth a look, the same line the Slack ping would use.
export const LONG_WAIT_MS = 15 * 60 * 1000;
