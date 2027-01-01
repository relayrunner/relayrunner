import { api } from "@/lib/api";

/** A workspace the user owns or admins, and whether an email about a workspace is on there. */
export type WorkspaceNotification = { id: string; name: string; slug: string; enabled: boolean };

/**
 * An email the signed-in user can turn on or off (GET /api/me/notifications). Emails about a
 * workspace list the user's workspaces, each with its own switch.
 */
export type NotificationSetting = {
  type: string;
  operator: boolean;
  enabled: boolean;
  workspaces?: WorkspaceNotification[];
};

/**
 * The address the user picked for one workspace's emails. Until it's confirmed, and for a workspace
 * without one, emails go to the account's address.
 */
export type SendTo = { workspaceId: string; email: string; confirmed: boolean };

/** `sendTo` is missing while the API is older than this dashboard. */
export function listNotifications() {
  return api<{ notifications: NotificationSetting[]; sendTo?: SendTo[] }>("/me/notifications");
}

/**
 * Picks the address for one workspace's emails, or the account's with null. A new address gets a
 * confirmation link, and picking it again sends another.
 */
export function pickSendTo(workspaceId: string, email: string | null) {
  return api<unknown>(`/me/notification-emails/${encodeURIComponent(workspaceId)}`, {
    method: "PUT",
    body: JSON.stringify({ email }),
  });
}

/** Turns an email on or off: for one workspace with `workspaceId`, otherwise for all of them. */
export function setNotification(type: string, enabled: boolean, workspaceId?: string) {
  return api<{ type: string; enabled: boolean }>(`/me/notifications/${encodeURIComponent(type)}`, {
    method: "PUT",
    body: JSON.stringify({ enabled, workspaceId }),
  });
}
