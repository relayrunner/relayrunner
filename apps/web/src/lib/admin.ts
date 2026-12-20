import type {
  CatalogProvider,
  ProviderStatus,
  ProviderTrust,
  UsageMethod,
} from "@relayrunner/providers/catalog";
import { api } from "@/lib/api";
import type { Setup } from "@/lib/admin-setup";
import type { WorkspaceRange } from "@/lib/admin-workspace";
import type {
  AdminPriceRow,
  AdminRate,
  DeletedWorkspace,
  PendingPrice,
  PriceCheckStatus,
} from "@relayrunner/api-types";
export type { AdminRate, PendingPrice, PriceCheckStatus };

/** Operator admin over users and workspaces (apps/api/src/routes/admin.ts). */
export type UserRole = "operator" | null;

export type AdminUser = {
  id: string;
  name: string;
  email: string;
  image: string | null;
  role: UserRole;
  createdAt: string;
  /** When they last agreed to the Terms of Service and Privacy Policy. */
  legalAgreedAt: string | null;
  /** How many workspaces they belong to. */
  workspaces: number;
};

export type AdminWorkspace = {
  id: string;
  name: string;
  slug: string;
  /** The GitHub account's avatar (#316). */
  logo: string | null;
  createdAt: string;
  members: { userId: string; name: string; email: string; role: string }[];
  githubAccounts: string[];
  /** Every member is an operator: one of our own, like the test repos' accounts. */
  internal: boolean;
  /** When each setup step first happened, or null when it hasn't yet. */
  setup: Setup;
};

export function listUsers() {
  return api<{ users: AdminUser[] }>("/admin/users");
}

export function setUserRole(id: string, role: UserRole) {
  return api<{ user: { id: string; role: UserRole } }>(`/admin/users/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ role }),
  });
}

export function listWorkspaces() {
  return api<{ workspaces: AdminWorkspace[] }>("/admin/workspaces");
}

/** A workspace's relay jobs in a range (GET /api/admin/workspaces/routed). */
export type RoutedJobs = {
  /** Jobs the Router picked a runner for. */
  routed: number;
  /** How many of those went to a machine. */
  machine: number;
  /** Relay jobs that found no runner, not counted in `routed`. */
  notRouted: number;
};

/** Every workspace's relay jobs in `range`, by workspace id. Workspaces with none are left out. */
export function listRoutedJobs(range: WorkspaceRange) {
  return api<{ range: WorkspaceRange; workspaces: Record<string, RoutedJobs> }>(
    `/admin/workspaces/routed?range=${range}`,
  );
}

export function deleteWorkspace(id: string, uninstallGitHubApp: boolean) {
  return api<{ workspace: DeletedWorkspace }>(`/admin/workspaces/${encodeURIComponent(id)}`, {
    method: "DELETE",
    body: JSON.stringify({ uninstallGitHubApp }),
  });
}

export function deleteUser(id: string, uninstallGitHubApp: boolean) {
  return api<{ workspaces: DeletedWorkspace[] }>(`/admin/users/${encodeURIComponent(id)}`, {
    method: "DELETE",
    body: JSON.stringify({ uninstallGitHubApp }),
  });
}

/** One line for what a delete removed. */
export function deletedNotice(workspace: DeletedWorkspace) {
  const parts = [`Deleted ${workspace.name}`];
  if (workspace.machines)
    parts.push(`${workspace.machines} machine${workspace.machines === 1 ? "" : "s"}`);
  if (workspace.uninstalled.length)
    parts.push(`uninstalled from ${workspace.uninstalled.join(", ")}`);
  if (workspace.forgotten.length)
    parts.push(`${workspace.forgotten.join(", ")} forgotten but still installed`);
  return `${parts.join(", ")}.`;
}

export function listPrices() {
  return api<{ rates: AdminRate[]; pending: PendingPrice[]; checks: PriceCheckStatus[] }>(
    "/admin/prices",
  );
}

export function approvePrice(id: string) {
  // null when it put a held price file read in force, rather than recording one price.
  return api<{ price: AdminPriceRow | null }>(`/admin/prices/${encodeURIComponent(id)}/approve`, {
    method: "POST",
  });
}

export function dismissPrice(id: string) {
  return api<{ ok: true }>(`/admin/prices/${encodeURIComponent(id)}/dismiss`, { method: "POST" });
}

export function runPriceCheck() {
  return api<{ ok: true }>("/admin/prices/check", { method: "POST" });
}

export type NewPrice = {
  provider: string;
  rate: string;
  usd: number;
  from: string;
  source?: string;
};

export function addPrice(price: NewPrice) {
  return api<{ price: AdminPriceRow }>("/admin/prices", {
    method: "POST",
    body: JSON.stringify(price),
  });
}

export function removePrice(id: string) {
  return api<{ ok: true }>(`/admin/prices/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** What an operator saves for a provider (apps/api/src/providers/routes/admin-providers.ts). */
export type ProviderFields = {
  name: string;
  summary: string;
  labels: string;
  /** Matching label prefixes; only used for providers operators add. */
  prefixes: string[];
  example: string;
  setup: string;
  dashboardUrl: string;
  docsUrl: string;
  /** An https image for an added provider's mark. */
  logoUrl: string;
  /** The price file the provider publishes, which the daily price check reads. */
  priceUrl: string;
  status: ProviderStatus;
  featured: boolean;
};

/** A provider's fields as an operator edits them, blank where it has none. */
export const providerFields = (provider: CatalogProvider): ProviderFields => ({
  name: provider.name,
  summary: provider.summary,
  labels: provider.labels,
  prefixes: provider.prefixes,
  example: provider.example ?? "",
  setup: provider.setup ?? "",
  dashboardUrl: provider.dashboardUrl ?? "",
  docsUrl: provider.docsUrl ?? "",
  logoUrl: provider.logoUrl ?? "",
  priceUrl: provider.priceUrl ?? "",
  status: provider.status,
  featured: provider.featured,
});

/** The workspace that manages a provider's listing, by provider id. */
export type ProviderWorkspace = { id: string; slug: string; name: string };

export function listProviders() {
  return api<{ providers: CatalogProvider[]; workspaces: Record<string, ProviderWorkspace> }>(
    "/admin/providers",
  );
}

/** Links a provider to the workspace (by slug) that manages its listing, or unlinks it with null. */
export function linkProviderWorkspace(id: string, workspace: string | null) {
  return api<{ ok: true }>(`/admin/providers/${encodeURIComponent(id)}/workspace`, {
    method: "PUT",
    body: JSON.stringify({ workspace }),
  });
}

export function addProvider(provider: ProviderFields & { id: string }) {
  return api<{ ok: true }>("/admin/providers", {
    method: "POST",
    body: JSON.stringify(provider),
  });
}

export function saveProvider(id: string, provider: ProviderFields) {
  return api<{ ok: true }>(`/admin/providers/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(provider),
  });
}

/**
 * What the Admin › Providers table changes in place, keeping the rest. Trust null clears it; a method
 * set to null follows the code again.
 */
export type ProviderFlags = {
  status?: ProviderStatus;
  featured?: boolean;
  trust?: ProviderTrust | null;
  method?: { method: UsageMethod; on: boolean | null };
};

export function setProviderFlags(id: string, flags: ProviderFlags) {
  return api<{ ok: true }>(`/admin/providers/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(flags),
  });
}

/** Puts a provider in code back as it was, or removes one an operator added. */
export function removeProvider(id: string) {
  return api<{ ok: true }>(`/admin/providers/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Jobs that finished, by result. */
export type JobCounts = { success: number; failed: number; cancelled: number };

/** Admin › Jobs (apps/api/src/ingest/job-counts.ts): finished jobs across every workspace. */
export type JobCountReport = {
  days: number;
  totals: JobCounts;
  /** Per hour with jobs, oldest first. */
  hours: (JobCounts & { at: number })[];
  /** Per GitHub installation that had jobs, most first. */
  installations: (JobCounts & {
    installationId: number;
    accountLogin: string;
    workspaceId: string | null;
    name: string;
    logo: string | null;
    internal: boolean;
  })[];
  /** How many of our own workspaces exist, counted or not. */
  internalWorkspaces: number;
};

export function getJobCounts(days: number, internal: boolean) {
  return api<JobCountReport>(`/admin/jobs?days=${days}&internal=${internal ? 1 : 0}`);
}

/** AI model calls (apps/api/src/routes/admin-ai.ts). */
export type AiSettings = {
  enabled: boolean;
  features: string[];
  workspaceDailyTokens: number;
  dailyTokens: number;
};

export type AiWorkspaceSetting = {
  enabled: boolean;
  /** Null allows every feature that's on globally. */
  features: string[] | null;
  /** Null uses the global per-workspace budget. */
  dailyTokens: number | null;
};

export type AiUsage = {
  calls: number;
  cacheHits: number;
  limited: number;
  failures: number;
  tokensToday: number;
};

export type AiAdmin = {
  /** Whether the API Worker has the Workers AI binding. */
  binding: boolean;
  gateway: string;
  model: string;
  features: { id: string; label: string }[];
  settings: AiSettings;
  usageDays: number;
  workspaces: {
    id: string;
    name: string;
    logo: string | null;
    /** When an owner or admin turned off AI for the workspace. Null means it's on, the default. */
    offAt: string | null;
    /** The operator override: a block, fewer features or another budget. Null allows. */
    setting: AiWorkspaceSetting | null;
    usage: AiUsage | null;
  }[];
};

export type AiResult =
  | { ok: true; answers: Record<string, unknown>; cached: boolean }
  | { ok: false; reason: "off" | "budget" | "rate_limited" | "failed" };

export function getAi() {
  return api<AiAdmin>("/admin/ai");
}

export function saveAi(settings: AiSettings) {
  return api<{ settings: AiSettings }>("/admin/ai", {
    method: "PUT",
    body: JSON.stringify(settings),
  });
}

export function saveWorkspaceAi(id: string, setting: AiWorkspaceSetting) {
  return api<{ setting: AiWorkspaceSetting }>(`/admin/ai/workspaces/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(setting),
  });
}

export function testAi(workspaceId: string, text: string) {
  return api<{ result: AiResult; ms: number }>("/admin/ai/test", {
    method: "POST",
    body: JSON.stringify({ workspaceId, text }),
  });
}
