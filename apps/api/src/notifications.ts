/**
 * Which emails a person gets, chosen in Account settings. Each type starts at its `on` default;
 * src/db/schema.ts notificationSetting keeps only what someone changed. Emails about a workspace
 * (`workspace: true`) can also be turned on or off for one workspace (notificationWorkspaceSetting),
 * which wins over the person's choice for the type.
 */
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { isMissingTable, schema, type Db } from "./db/index.ts";
import { isOperator, MANAGER_ROLES } from "./auth/roles.ts";
import { NOTIFICATION_TYPES, type NotificationType } from "@relayrunner/email/catalog";

/** The types this user can choose: operator alerts only for operators. */
export function notificationTypesFor(user: { role?: string | null }) {
  const operator = isOperator(user);
  return (Object.keys(NOTIFICATION_TYPES) as NotificationType[]).filter(
    (type) => operator || !NOTIFICATION_TYPES[type].operator,
  );
}

/**
 * Each type the user can choose, and whether it's on. Emails about a workspace also list the
 * workspaces the user owns or admins, each with whether it's on there.
 */
export async function notificationSettings(db: Db, user: { id: string; role?: string | null }) {
  const [chosen, workspaces] = await Promise.all([
    choices(db, user.id),
    managedWorkspaces(db, user.id),
  ]);
  return notificationTypesFor(user).map((type) => {
    const enabled = chosen.get(type) ?? NOTIFICATION_TYPES[type].on;
    return {
      type,
      operator: NOTIFICATION_TYPES[type].operator,
      enabled,
      ...(NOTIFICATION_TYPES[type].workspace && {
        workspaces: workspaces.map(({ id, name, slug, choices }) => ({
          id,
          name,
          slug,
          enabled: choices.get(type) ?? enabled,
        })),
      }),
    };
  });
}

/**
 * Turns a type on or off for the user. For an email about a workspace this is the choice for
 * every workspace, so it clears what they chose for single workspaces.
 */
export async function setNotification(
  db: Db,
  userId: string,
  type: NotificationType,
  enabled: boolean,
) {
  const updatedAt = new Date();
  const upsert = db
    .insert(schema.notificationSetting)
    .values({ userId, type, enabled, updatedAt })
    .onConflictDoUpdate({
      target: [schema.notificationSetting.userId, schema.notificationSetting.type],
      set: { enabled, updatedAt },
    });
  if (!NOTIFICATION_TYPES[type].workspace) {
    await upsert;
    return;
  }
  const perWorkspace = schema.notificationWorkspaceSetting;
  await db
    .batch([
      upsert,
      db
        .delete(perWorkspace)
        .where(and(eq(perWorkspace.userId, userId), eq(perWorkspace.type, type))),
    ])
    .catch(async (error) => {
      // Before the per-workspace table's migration, only the type's choice is stored.
      if (!isMissingTable(error)) throw error;
      await upsert;
    });
}

/** Turns an email about a workspace on or off for one workspace the user owns or admins. */
export async function setWorkspaceNotification(
  db: Db,
  userId: string,
  workspaceId: string,
  type: NotificationType,
  enabled: boolean,
) {
  const updatedAt = new Date();
  const perWorkspace = schema.notificationWorkspaceSetting;
  await db
    .insert(perWorkspace)
    .values({ userId, workspaceId, type, enabled, updatedAt })
    .onConflictDoUpdate({
      target: [perWorkspace.userId, perWorkspace.workspaceId, perWorkspace.type],
      set: { enabled, updatedAt },
    });
}

/** Whether the user owns or admins the workspace, so can choose its emails. */
export async function managesWorkspace(db: Db, userId: string, workspaceId: string) {
  const member = schema.workspaceMember;
  const [row] = await db
    .select({ role: member.role })
    .from(member)
    .where(
      and(
        eq(member.userId, userId),
        eq(member.workspaceId, workspaceId),
        inArray(member.role, [...MANAGER_ROLES]),
      ),
    );
  return Boolean(row);
}

export async function wantsEmail(db: Db, userId: string, type: NotificationType) {
  return (await choices(db, userId)).get(type) ?? NOTIFICATION_TYPES[type].on;
}

/** Email addresses of the operators who want their own copy of this alert. */
export async function operatorRecipients(db: Db, type: NotificationType) {
  const setting = schema.notificationSetting;
  const rows = await db
    .select({ email: schema.user.email })
    .from(schema.user)
    .leftJoin(setting, and(eq(setting.userId, schema.user.id), eq(setting.type, type)))
    .where(and(eq(schema.user.role, "operator"), wanted(type)));
  return rows.map((row) => row.email);
}

/**
 * A workspace's owners and admins who want this email, for the emails about a workspace: their
 * choice for this workspace, else their choice for the type, else the type's default. Each at the
 * address they picked for the workspace.
 */
export async function workspaceRecipients(db: Db, workspaceId: string, type: NotificationType) {
  return atPickedAddress(db, workspaceId, managersWanting(db, workspaceId, type));
}

/** Where a workspace's owners and admins get an email about it that nobody can turn off. */
export async function workspaceManagerEmails(db: Db, workspaceId: string) {
  const member = schema.workspaceMember;
  const managers = db
    .select({ userId: schema.user.id, email: schema.user.email })
    .from(member)
    .innerJoin(schema.user, eq(schema.user.id, member.userId))
    .where(and(eq(member.workspaceId, workspaceId), inArray(member.role, [...MANAGER_ROLES])));
  const people = await atPickedAddress(db, workspaceId, managers);
  return [...new Set(people.map(({ email }) => email))]; // two people can share an address
}

/** People with their account's address, each at the one they picked for the workspace instead. */
async function atPickedAddress(
  db: Db,
  workspaceId: string,
  people: PromiseLike<{ userId: string; email: string }[]>,
) {
  const [all, picked] = await Promise.all([people, pickedAddresses(db, workspaceId)]);
  return all.map(({ userId, email }) => ({ userId, email: picked.get(userId) ?? email }));
}

async function managersWanting(db: Db, workspaceId: string, type: NotificationType) {
  const member = schema.workspaceMember;
  const setting = schema.notificationSetting;
  const perWorkspace = schema.notificationWorkspaceSetting;
  const managers = and(
    eq(member.workspaceId, workspaceId),
    inArray(member.role, [...MANAGER_ROLES]),
  );
  const query = () =>
    db
      .select({ userId: schema.user.id, email: schema.user.email })
      .from(member)
      .innerJoin(schema.user, eq(schema.user.id, member.userId))
      .leftJoin(setting, and(eq(setting.userId, member.userId), eq(setting.type, type)));
  try {
    return await query()
      .leftJoin(
        perWorkspace,
        and(
          eq(perWorkspace.userId, member.userId),
          eq(perWorkspace.workspaceId, workspaceId),
          eq(perWorkspace.type, type),
        ),
      )
      .where(
        and(
          managers,
          or(eq(perWorkspace.enabled, true), and(isNull(perWorkspace.enabled), wanted(type))),
        ),
      );
  } catch (error) {
    // Before the per-workspace table's migration, only the type's choice counts.
    if (!isMissingTable(error)) throw error;
    return query().where(and(managers, wanted(type)));
  }
}

// The setting join's condition for "wants this type": its choice, or the type's default.
const wanted = (type: NotificationType) => {
  const setting = schema.notificationSetting;
  return NOTIFICATION_TYPES[type].on
    ? or(isNull(setting.enabled), eq(setting.enabled, true))
    : eq(setting.enabled, true);
};

/** What the user chose for each type they changed. */
async function choices(db: Db, userId: string) {
  const rows = await db
    .select({ type: schema.notificationSetting.type, enabled: schema.notificationSetting.enabled })
    .from(schema.notificationSetting)
    .where(eq(schema.notificationSetting.userId, userId));
  return new Map(rows.map((row) => [row.type, row.enabled]));
}

/** The workspaces the user owns or admins, with what they chose for each one's emails. */
async function managedWorkspaces(db: Db, userId: string) {
  const member = schema.workspaceMember;
  const workspaces = await db
    .select({ id: schema.workspace.id, name: schema.workspace.name, slug: schema.workspace.slug })
    .from(member)
    .innerJoin(schema.workspace, eq(schema.workspace.id, member.workspaceId))
    .where(and(eq(member.userId, userId), inArray(member.role, [...MANAGER_ROLES])))
    .orderBy(sql`lower(${schema.workspace.name})`);
  if (!workspaces.length) return [];
  const perWorkspace = schema.notificationWorkspaceSetting;
  const rows = await db
    .select({
      workspaceId: perWorkspace.workspaceId,
      type: perWorkspace.type,
      enabled: perWorkspace.enabled,
    })
    .from(perWorkspace)
    .where(eq(perWorkspace.userId, userId))
    .catch(noneYet);
  return workspaces.map((workspace) => ({
    ...workspace,
    choices: new Map(
      rows.filter((row) => row.workspaceId === workspace.id).map((row) => [row.type, row.enabled]),
    ),
  }));
}

// Before a table's migration, nobody has chosen anything in it.
const noneYet = (error: unknown) => {
  if (isMissingTable(error)) return [];
  throw error;
};

/** The confirmed address each person picked for a workspace's emails, by user id. */
async function pickedAddresses(db: Db, workspaceId: string) {
  const picks = schema.notificationEmail;
  const rows = await db
    .select({ userId: picks.userId, email: picks.email })
    .from(picks)
    .where(and(eq(picks.workspaceId, workspaceId), isNotNull(picks.confirmedAt)))
    .catch(noneYet);
  return new Map(rows.map((row) => [row.userId, row.email]));
}

/**
 * The workspaces whose emails the person sends to another address, and whether it's confirmed.
 * Undefined before the table's migration, so the dashboard doesn't offer the choice yet.
 */
export async function emailChoices(db: Db, userId: string) {
  const picks = schema.notificationEmail;
  const rows = await db
    .select({ workspaceId: picks.workspaceId, email: picks.email, confirmedAt: picks.confirmedAt })
    .from(picks)
    .where(eq(picks.userId, userId))
    .catch((error) => {
      if (isMissingTable(error)) return undefined;
      throw error;
    });
  return rows?.map(({ confirmedAt, ...row }) => ({ ...row, confirmed: confirmedAt !== null }));
}
