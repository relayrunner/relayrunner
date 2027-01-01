// The settings changed on the sample dashboard, kept until the page reloads. Each answers its GET and
// its change (lib/sample/answers.ts).
import type { AutoJob } from "@relayrunner/api-types";
import { NOTIFICATION_TYPES } from "@relayrunner/email/catalog";
import { DEFAULT_RETRY_SETTINGS, type RetrySettings } from "@relayrunner/runner-order";
import type { ConnectedAgent } from "../agents.ts";
import type { NotificationSetting, SendTo } from "../notifications.ts";
import { sampleAutoJobs } from "./router-setup.ts";

const DAY_MS = 86_400_000;

let retries: RetrySettings = DEFAULT_RETRY_SETTINGS;
export const sampleRetries = () => retries;
export function setSampleRetries(settings: RetrySettings) {
  retries = settings;
}

let ai: { offAt: string | null; saved: boolean } = { offAt: null, saved: true };
export const sampleAi = () => ai;
export function setSampleAi(enabled: boolean) {
  ai = { ...ai, offAt: enabled ? null : new Date().toISOString() };
}
export function deleteSampleAiAnswers() {
  ai = { ...ai, saved: false };
}

// Whether the Router skips runner types whose jobs stop starting.
let skipping = true;
export const sampleSkipping = () => skipping;
export function setSampleSkipping(enabled: boolean) {
  skipping = enabled;
}

let autoJobs = sampleAutoJobs();
export const sampleAutoJobSettings = () => autoJobs;
export function setSampleAutoSize(size: number) {
  autoJobs = { ...autoJobs, size };
}
export function setSampleAutoJob(id: number, setting: Pick<AutoJob, "size" | "first">) {
  const jobs = autoJobs.jobs.map((job) =>
    job.id === id ? { ...job, ...setting, updatedAt: Date.now() } : job,
  );
  autoJobs = { ...autoJobs, jobs };
}

// Two agents signed in through the MCP server, one of which may change settings.
const agent = (id: string, clientName: string, daysAgo: number, canWrite: boolean) => ({
  id,
  clientName,
  clientUri: null,
  connectedAt: new Date(Date.now() - daysAgo * DAY_MS).toISOString(),
  canWrite,
  platform: null,
});
let agents: ConnectedAgent[] = [
  agent("sample-claude", "Claude", 21, true),
  agent("sample-codex", "Codex", 6, false),
];
export const sampleAgents = () => ({ mcpUrl: "https://agents.relayrunner.dev/mcp", agents });
export function disconnectSampleAgent(id: string) {
  agents = agents.filter((each) => each.id !== id);
}
export function setSampleAgentChanges(id: string, canWrite: boolean) {
  agents = agents.map((each) => (each.id === id ? { ...each, canWrite } : each));
  return { canWrite };
}

// Every email a person can choose, at its default. Operators' own show only in the dev preview.
let notifications: NotificationSetting[] = Object.entries(NOTIFICATION_TYPES)
  .filter(([, { operator }]) => !import.meta.env.DEMO || !operator)
  .map(([type, { operator, on, workspace }]) => ({
    type,
    operator,
    enabled: on,
    ...(workspace && { workspaces: [{ id: "dev", name: "Acme", slug: "acme", enabled: on }] }),
  }));
export const sampleNotifications = () => notifications;
/** One workspace's email with `workspaceId`, otherwise every workspace's. */
export function setSampleNotification(type: string, enabled: boolean, workspaceId?: string) {
  notifications = notifications.map((each) => {
    if (each.type !== type) return each;
    const workspaces = each.workspaces?.map((workspace) =>
      !workspaceId || workspace.id === workspaceId ? { ...workspace, enabled } : workspace,
    );
    return { ...each, enabled: workspaceId ? each.enabled : enabled, workspaces };
  });
  return { type, enabled };
}

// Where each workspace's emails go. Nothing is sent, so a new address stays unconfirmed.
let sendTo: SendTo[] = [];
export const sampleSendTo = () => sendTo;
export function pickSampleSendTo(workspaceId: string, email: string | null) {
  sendTo = sendTo.filter((each) => each.workspaceId !== workspaceId);
  if (email === null) return { workspaceId, email };
  const picked = { workspaceId, email, confirmed: false };
  sendTo = [...sendTo, picked];
  return picked;
}
