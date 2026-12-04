// What the App asks each org and personal account for, and what's still waiting for an owner to
// accept. GitHub keeps an installation on the permissions it was granted until an owner accepts
// new ones, so a feature that needs a newer permission is off there until then. The dashboard
// names those features and links to the page on GitHub where an owner accepts them.

// Permissions a feature needs, by GitHub's name, with the level it needs and the feature. Only
// ones added after the App's first release are listed: older installs all have the rest.
const NEEDED = [
  {
    permission: "pull_requests",
    level: "write",
    feature: "Failing tests comments on pull requests",
  },
] as const;

const RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

/** A permission an installation hasn't accepted yet, and the feature that's off until it does. */
export interface MissingPermission {
  permission: string;
  level: string;
  feature: string;
}

/**
 * The permissions an installation hasn't accepted, from what it granted. Empty while what it
 * granted isn't known yet, and for enterprise installs, which only get enterprise permissions.
 */
export function missingPermissions(installation: {
  accountType: string;
  permissions: Record<string, string> | null;
}): MissingPermission[] {
  const { permissions } = installation;
  if (!permissions || installation.accountType === "Enterprise") return [];
  return NEEDED.filter(
    ({ permission, level }) => (RANK[permissions[permission] ?? ""] ?? 0) < RANK[level]!,
  ).map((needed) => ({ ...needed }));
}
