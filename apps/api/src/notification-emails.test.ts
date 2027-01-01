import { beforeEach, describe, expect, test, vi } from "vitest";
import { agentMayCall } from "./auth/agent-auth.ts";
import { createDb } from "./db/index.ts";
import type { Env } from "./env.ts";
import { workspaceManagerEmails, workspaceRecipients } from "./notifications.ts";
import * as testing from "./testing.ts";

type Sent = { to: string; subject: string; text: string };
const send = vi.fn(async (_message: Sent) => ({ messageId: "m" }));
let env: Env;

// Each on its own database, since the daily limit for an address counts everyone's links.
beforeEach(async () => {
  send.mockClear();
  env = { ...(await testing.createTestEnv()), EMAIL: { send } as unknown as SendEmail };
});

const db = () => createDb(env.DB);
const pick = (cookie: string, workspaceId: string, email: unknown) =>
  testing.call(env, `/me/notification-emails/${workspaceId}`, cookie, { email }, "PUT");
const sendTo = async (cookie: string) =>
  ((await (await testing.call(env, "/me/notifications", cookie)).json()) as { sendTo: unknown })
    .sendTo;
/** The confirmation emails sent, without the welcome email each sign-in sends. */
const asked = () =>
  send.mock.calls
    .map(([message]) => message)
    .filter(({ text }) => text.includes("/confirm-email/"));
/** The last one's link, as a path. */
const lastLink = () => /\/api(\/confirm-email\/\S+)/.exec(asked().at(-1)!.text)![1]!;
const open = (path: string) => testing.call(env, path, "", undefined, "GET");
const digestTo = async (workspaceId: string) =>
  (await workspaceRecipients(db(), workspaceId, "weekly-digest")).map(({ email }) => email);

async function setUp() {
  const person = await testing.signIn(env);
  const { workspace: work } = await testing.createWorkspace(env, person.cookie, "Work", "work");
  const { workspace: side } = await testing.createWorkspace(env, person.cookie, "Side", "side");
  return { ...person, work, side };
}

describe("the address a workspace's emails go to", () => {
  test("takes over once its link is confirmed, for that person and workspace only", async () => {
    const { user, cookie, work, side } = await setUp();
    const admin = await testing.joinWorkspace(env, work.id, "admin");
    expect(await sendTo(cookie)).toEqual([]);

    const picked = await pick(cookie, work.id, " Me@Work.example ");
    expect(await picked.json()).toEqual({
      workspaceId: work.id,
      email: "me@work.example",
      confirmed: false,
    });
    expect(asked().map(({ to }) => to)).toEqual(["me@work.example"]);
    expect(asked()[0]!.text).toContain(user.email);

    // Opening the link isn't enough, since mail scanners do that.
    const page = await open(lastLink());
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("me@work.example");
    expect((await digestTo(work.id)).sort()).toEqual([user.email, admin.user.email].sort());

    expect((await testing.call(env, lastLink(), "", {})).status).toBe(200);
    expect(await sendTo(cookie)).toEqual([
      { workspaceId: work.id, email: "me@work.example", confirmed: true },
    ]);
    expect((await digestTo(work.id)).sort()).toEqual(["me@work.example", admin.user.email].sort());
    expect((await workspaceManagerEmails(db(), work.id)).sort()).toEqual(
      ["me@work.example", admin.user.email].sort(),
    );
    expect(await digestTo(side.id)).toEqual([user.email]);

    // Confirmed once, it works for their other workspaces without another link.
    expect(await (await pick(cookie, side.id, "me@work.example")).json()).toMatchObject({
      confirmed: true,
    });
    expect(asked()).toHaveLength(1);
    expect(await digestTo(side.id)).toEqual(["me@work.example"]);

    // Someone else picking it still has to confirm it.
    expect(await (await pick(admin.cookie, work.id, "me@work.example")).json()).toMatchObject({
      confirmed: false,
    });
    expect(await digestTo(work.id)).toContain(admin.user.email);

    // Null and the account's own address both go back to the account.
    await pick(cookie, work.id, null);
    await pick(cookie, side.id, user.email.toUpperCase());
    expect(await sendTo(cookie)).toEqual([]);
    expect(await digestTo(side.id)).toEqual([user.email]);
  });

  test("a link for an address nobody waits for, an old one and a made-up one confirm nothing", async () => {
    const { user, cookie, work } = await setUp();
    await pick(cookie, work.id, "typo@work.example");
    const first = lastLink();
    await pick(cookie, work.id, "me@work.example");
    expect(await (await testing.call(env, first, "", {})).text()).toContain("Nothing to confirm");
    expect(await digestTo(work.id)).toEqual([user.email]);

    await env.DB.prepare("update notification_email_link set created_at = created_at - 86400001")
      .bind()
      .run();
    expect((await open(lastLink())).status).toBe(404);
    expect((await testing.call(env, lastLink(), "", {})).status).toBe(404);
    expect((await testing.call(env, "/confirm-email/nope", "", {})).status).toBe(404);
    expect(await digestTo(work.id)).toEqual([user.email]);
  });

  test("only owners and admins can pick one, and only a real address", async () => {
    const { cookie, work } = await setUp();
    const member = await testing.joinWorkspace(env, work.id, "member");
    const stranger = await testing.signIn(env);
    expect((await pick(member.cookie, work.id, "a@b.example")).status).toBe(404);
    expect((await pick(stranger.cookie, work.id, "a@b.example")).status).toBe(404);
    expect((await pick("", work.id, "a@b.example")).status).toBe(401);
    for (const email of ["nope", "a@b.example, c@d.example", "", 4, undefined])
      expect((await pick(cookie, work.id, email)).status).toBe(400);
    expect(agentMayCall("PUT", `/api/me/notification-emails/${work.id}`)).toBe(false);
    expect(asked()).toEqual([]);
  });

  test("caps confirmation emails per address and per person", async () => {
    const { cookie, work } = await setUp();
    for (let i = 0; i < 5; i += 1)
      expect((await pick(cookie, work.id, "victim@work.example")).status).toBe(200);
    expect((await pick(cookie, work.id, "victim@work.example")).status).toBe(429);
    // Someone else can't send it more either.
    const other = await testing.joinWorkspace(env, work.id, "admin");
    expect((await pick(other.cookie, work.id, "victim@work.example")).status).toBe(429);
    for (let i = 0; i < 5; i += 1)
      expect((await pick(cookie, work.id, `a${i}@work.example`)).status).toBe(200);
    expect((await pick(cookie, work.id, "one-more@work.example")).status).toBe(429);
    expect(asked()).toHaveLength(10);
  });

  test("confirming while another link is on its way counts", async () => {
    const { cookie, work } = await setUp();
    await pick(cookie, work.id, "me@work.example");
    const first = lastLink();
    send.mockImplementationOnce(async () => {
      await testing.call(env, first, "", {});
      return { messageId: "m" };
    });
    expect((await pick(cookie, work.id, "me@work.example")).status).toBe(200);
    expect(await digestTo(work.id)).toEqual(["me@work.example"]);
  });

  test("a failed top-up notice reaches a shared address once", async () => {
    const { cookie, work } = await setUp();
    const admin = await testing.joinWorkspace(env, work.id, "admin");
    for (const each of [cookie, admin.cookie]) {
      await pick(each, work.id, "billing@work.example");
      await testing.call(env, lastLink(), "", {});
    }
    expect(await workspaceManagerEmails(db(), work.id)).toEqual(["billing@work.example"]);
  });

  test("an email that can't be sent changes nothing", async () => {
    const { cookie, work } = await setUp();
    send.mockRejectedValueOnce(new Error("refused"));
    expect((await pick(cookie, work.id, "me@work.example")).status).toBe(502);
    expect(await sendTo(cookie)).toEqual([]);
  });

  test("before the migration, emails go to the account's address", async () => {
    const { user, cookie, work } = await setUp();
    await env.DB.prepare("drop table notification_email").run();
    expect(await sendTo(cookie)).toBeUndefined();
    expect(await digestTo(work.id)).toEqual([user.email]);
  });
});
