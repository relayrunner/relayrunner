/**
 * The link that confirms an address for a workspace's emails (src/notification-emails.ts). It works
 * without signing in, since having it shows the person reads mail there. Opening it shows a button,
 * because mail scanners open links on their own.
 */
import { escapeHtml } from "@relayrunner/email";
import { Hono } from "hono";
import type { AppEnv } from "./app.ts";
import { createDb } from "./db/index.ts";
import { emailPage } from "./email-page.ts";
import type { Env } from "./env.ts";
import { confirmEmail, readLink } from "./notification-emails.ts";

const notFound = (env: Env) =>
  emailPage(
    env,
    "This link doesn't work",
    "<p>Links work for a day. You can send a new one from your settings.</p>",
    404,
  );

export const confirmEmailRoutes = new Hono<AppEnv>()
  .get("/:token", async (c) => {
    const link = await readLink(createDb(c.env.DB), c.req.param("token"));
    if (!link) return notFound(c.env);
    return emailPage(
      c.env,
      "Get RelayRunner emails here?",
      `<p>The RelayRunner account ${escapeHtml(link.account)} wants to send its workspace emails to ${escapeHtml(link.email)}.</p>
<form method="post" style="margin-bottom:20px"><button type="submit">Confirm address</button></form>`,
    );
  })
  .post("/:token", async (c) => {
    const db = createDb(c.env.DB);
    const link = await readLink(db, c.req.param("token"));
    if (!link) return notFound(c.env);
    if (!(await confirmEmail(db, link))) {
      return emailPage(
        c.env,
        "Nothing to confirm",
        `<p>No workspace sends its emails to ${escapeHtml(link.email)} anymore. You can pick it again in your settings.</p>`,
      );
    }
    return emailPage(
      c.env,
      "Address confirmed",
      `<p>Emails for the workspaces that picked ${escapeHtml(link.email)} now go there.</p>`,
    );
  });
