import type { Flags, PlanTrial } from "@relayrunner/api-types";
import { api } from "@/lib/api";

/** A GitHub App installation: the org or personal account it's on and what it can see. */
export type Installation = {
  id: number;
  accountLogin: string;
  accountType: string;
  repositorySelection: "all" | "selected";
  suspendedAt: string | null;
  /** When the App was uninstalled. The workspace is inactive until it's installed again. */
  uninstalledAt?: string | null;
  /** The installation's settings page on GitHub, where an owner also accepts new permissions. */
  settingsUrl: string;
  /** Permissions the App asks for that the account hasn't accepted, and what's off until then. */
  missingPermissions?: { permission: string; level: string; feature: string }[];
};

/** GET /api/workspaces/current: the active workspace as the gateway sees it. */
export type CurrentWorkspace = {
  workspace: {
    id: string;
    name: string;
    slug: string;
    /** The GitHub account's avatar (#316). */
    logo: string | null;
    createdAt: string;
  };
  role: string;
  /**
   * True while GitHub hasn't yet said who installed the App on this org, so its installer still
   * reads as a member. Usually a few seconds right after installing.
   */
  ownerPending?: boolean;
  installations: Installation[];
  /** The runner provider this workspace speaks for, which gives it a Provider page. */
  provider: string | null;
  /** The plan it's trying for free, or null. */
  trial: PlanTrial | null;
};

export type DashboardRead = Promise<{ current: CurrentWorkspace; flags: Flags } | null>;

/** Consume the document's preload once. Fall back to the usual reads if another tab
 * switched accounts or workspaces, or an older API didn't include the flags. */
export function takeDashboard(userId: string, workspaceId: string): DashboardRead | undefined {
  const link = document.getElementById("dashboard-preload");
  if (!link) return;
  link.removeAttribute("id");
  return fetch("/api/workspaces/current?dashboard=1", { credentials: "include" })
    .then(async (response) => {
      if (!response.ok) return null;
      const { dashboard, ...current } = (await response.json()) as CurrentWorkspace & {
        dashboard?: { userId: string; flags: Flags };
      };
      if (dashboard?.userId !== userId || current.workspace.id !== workspaceId) return null;
      return { current, flags: dashboard.flags };
    })
    .catch(() => null);
}

export function getCurrentWorkspace(initial?: DashboardRead): Promise<CurrentWorkspace> {
  if (initial) return initial.then((data) => data?.current ?? getCurrentWorkspace());
  return api<CurrentWorkspace>("/workspaces/current");
}

/** One GitHub API rate limit bucket. `reset` is when the hourly window starts over. */
export type RateLimitBucket = { limit: number; used: number; remaining: number; reset: string };

/** GET /api/github/installations/:id/rate-limit: the installation's quota, read live from GitHub. */
export type RateLimits = {
  core: RateLimitBucket | null;
  graphql: RateLimitBucket | null;
  actionsRunnerRegistration: RateLimitBucket | null;
};

export function getRateLimits(installationId: number) {
  return api<RateLimits>(`/github/installations/${installationId}/rate-limit`);
}
