/**
 * Where each workspace's emails go: a person can pick an address per workspace they own or admin
 * (Settings › Notifications, "Send to"). Without one, and until the one they picked is confirmed
 * with the link we send there (src/confirm-email.ts), emails go to their account's address.
 * Security emails always do.
 */
import { AppError } from "@relayrunner/errors";
import { and, eq, isNotNull, lt, sql } from "drizzle-orm";
import { base64url } from "./base64url.ts";
import { schema, type Db } from "./db/index.ts";
import { dashboardUrl, sendEmail } from "./email.ts";
import type { Env } from "./env.ts";
import { sha256Hex } from "./sha256.ts";
import { DAY_MS } from "./time.ts";

const picks = schema.notificationEmail;
const links = schema.notificationEmailLink;

/** How long a confirmation link works. */
const LINK_MS = DAY_MS;
// Confirmation emails go to addresses nobody has confirmed, so each person can only send so many in
// a day, and each address only gets so many, whoever asks.
const LINKS_PER_USER = 10;
const LINKS_PER_ADDRESS = 5;

/**
 * Picks the address for one workspace's emails: null, or the account's own, goes back to the
 * account. An address the person already confirmed counts right away; any other gets a link first.
 */
export async function pickEmail(
  env: Env,
  db: Db,
  user: { id: string; email: string },
  workspaceId: string,
  address: string | null,
) {
  const email = address?.toLowerCase() ?? null;
  if (email === null || email === user.email.toLowerCase()) {
    await db
      .delete(picks)
      .where(and(eq(picks.userId, user.id), eq(picks.workspaceId, workspaceId)));
    return { workspaceId, email: null, confirmed: true };
  }
  const [known] = await db
    .select({ confirmedAt: picks.confirmedAt })
    .from(picks)
    .where(and(eq(picks.userId, user.id), eq(picks.email, email), isNotNull(picks.confirmedAt)))
    .limit(1);
  if (!known) await sendLink(env, db, user, email);
  const choice = { email, confirmedAt: known?.confirmedAt ?? null, updatedAt: new Date() };
  await db
    .insert(picks)
    .values({ userId: user.id, workspaceId, ...choice })
    .onConflictDoUpdate({
      target: [picks.userId, picks.workspaceId],
      set: {
        ...choice,
        // They may have confirmed it with an earlier link while this one was being sent.
        confirmedAt: sql`case when ${picks.email} = excluded.email
          then coalesce(${picks.confirmedAt}, excluded.confirmed_at)
          else excluded.confirmed_at end`,
      },
    });
  return { workspaceId, email, confirmed: Boolean(known) };
}

async function sendLink(env: Env, db: Db, user: { id: string; email: string }, email: string) {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const id = await sha256Hex(token);
  const now = Date.now();
  await db.delete(links).where(lt(links.createdAt, new Date(now - LINK_MS)));
  // Counted as it's saved, in one statement, so links asked for at once can't pass a limit together.
  const { meta } = await db.run(sql`
    insert into ${links} (id, user_id, email, created_at)
    select ${id}, ${user.id}, ${email}, ${now}
    where (select count(*) from ${links} where ${links.userId} = ${user.id}) < ${LINKS_PER_USER}
      and (select count(*) from ${links} where ${links.email} = ${email}) < ${LINKS_PER_ADDRESS}`);
  if (!meta.changes) throw new AppError("EMAIL_LINK_LIMIT");
  const sent = await sendEmail(env, {
    to: email,
    template: "confirm-email",
    context: {
      account: user.email,
      confirmUrl: `${dashboardUrl(env)}/api/confirm-email/${token}`,
    },
  });
  if (sent) return;
  await db.delete(links).where(eq(links.id, id));
  throw new AppError("EMAIL_NOT_SENT");
}

/** Who a confirmation link is for and the address it confirms, or null when it doesn't work. */
export async function readLink(db: Db, token: string) {
  const [link] = await db
    .select({
      userId: links.userId,
      email: links.email,
      account: schema.user.email,
      createdAt: links.createdAt,
    })
    .from(links)
    .innerJoin(schema.user, eq(schema.user.id, links.userId))
    .where(eq(links.id, await sha256Hex(token)));
  return link && link.createdAt.getTime() > Date.now() - LINK_MS ? link : null;
}

/**
 * Confirms the address for every workspace the person picked it for. False when they've since
 * picked another everywhere.
 */
export async function confirmEmail(db: Db, { userId, email }: { userId: string; email: string }) {
  const rows = await db
    .update(picks)
    .set({ confirmedAt: new Date() })
    .where(and(eq(picks.userId, userId), eq(picks.email, email)))
    .returning({ email: picks.email });
  return rows.length > 0;
}
