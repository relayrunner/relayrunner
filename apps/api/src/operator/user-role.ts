// Granting and revoking a user's global role (user.role, auth/roles.ts), from Admin › Users
// (routes/admin.ts) and the operator MCP server (operator/ops-actions.ts) alike.
import { AppError } from "@relayrunner/errors";
import { eq } from "drizzle-orm";
import { schema, type Db } from "../db/index.ts";
import { log } from "../log.ts";
import type { USER_ROLES } from "../auth/roles.ts";

type UserRole = (typeof USER_ROLES)[number] | null;

/**
 * Refuses to take the caller's own operator role, so nobody locks the last one out by accident.
 * Throws NOT_FOUND for an unknown user.
 */
export function checkRoleChange(byUserId: string, userId: string, role: UserRole) {
  if (userId === byUserId && role !== "operator") throw new AppError("CANNOT_DEMOTE_SELF");
}

export async function setUserRole(
  db: Db,
  by: { userId: string; accessId?: string },
  userId: string,
  role: UserRole,
) {
  checkRoleChange(by.userId, userId, role);
  const [updated] = await db
    .update(schema.user)
    .set({ role })
    .where(eq(schema.user.id, userId))
    .returning({ id: schema.user.id, role: schema.user.role });
  if (!updated) throw new AppError("NOT_FOUND");
  log.info("admin.user_role_changed", "user role changed", {
    byUserId: by.userId,
    accessId: by.accessId,
    userId,
    role: updated.role,
  });
  return updated;
}
