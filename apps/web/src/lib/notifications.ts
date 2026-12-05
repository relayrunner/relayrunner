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

export function listNotifications() {
  return api<{ notifications: NotificationSetting[] }>("/me/notifications");
}

/** Turns an email on or off: for one workspace with `workspaceId`, otherwise for all of them. */
export function setNotification(type: string, enabled: boolean, workspaceId?: string) {
  return api<{ type: string; enabled: boolean }>(`/me/notifications/${encodeURIComponent(type)}`, {
    method: "PUT",
    body: JSON.stringify({ enabled, workspaceId }),
  });
}
