/**
 * Unsubscribe links for emails people get on a schedule (the weekly digest), so turning one off
 * needs no sign-in. The link carries the user and the email type, signed with BETTER_AUTH_SECRET;
 * opening it shows a button, since mail scanners open links on their own, and the POST (the
 * button, or a mail client's one-click unsubscribe per RFC 8058) turns that type off.
 */
import { Hono } from "hono";
import type { AppEnv } from "./app.ts";
import { base64url, fromBase64url } from "./base64url.ts";
import { createDb } from "./db/index.ts";
import { dashboardUrl } from "./email.ts";
import type { Env } from "./env.ts";
import { isNotificationType, type NotificationType, setNotification } from "./notifications.ts";

// What each email is called on the page, for the types an unsubscribe link can turn off.
const NAMES: Partial<Record<NotificationType, string>> = {
  "weekly-digest": "the weekly CI digest",
};

const encoder = new TextEncoder();

function key(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

const payload = (userId: string, type: string) => encoder.encode(`unsubscribe:${userId}:${type}`);

/** `<user>.<type>.<signature>`, the user id base64url'd since ids can hold any character. */
export async function unsubscribeToken(secret: string, userId: string, type: NotificationType) {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await key(secret, "sign"),
    payload(userId, type),
  );
  return `${base64url(encoder.encode(userId))}.${type}.${base64url(new Uint8Array(signature))}`;
}

/** The user and email type a token names, or null when it's not one we signed. */
export async function readUnsubscribeToken(secret: string, token: string) {
  const [user, type, signature, extra] = token.split(".");
  if (!user || !type || !signature || extra !== undefined || !isNotificationType(type)) return null;
  try {
    const userId = new TextDecoder().decode(fromBase64url(user));
    const ok = await crypto.subtle.verify(
      "HMAC",
      await key(secret, "verify"),
      fromBase64url(signature),
      payload(userId, type),
    );
    return ok ? { userId, type } : null;
  } catch {
    return null;
  }
}

export async function unsubscribeUrl(
  env: Pick<Env, "DASHBOARD_URL" | "BETTER_AUTH_URL" | "BETTER_AUTH_SECRET">,
  userId: string,
  type: NotificationType,
) {
  return `${dashboardUrl(env)}/api/unsubscribe/${await unsubscribeToken(env.BETTER_AUTH_SECRET, userId, type)}`;
}

function page(env: Env, title: string, body: string, status: 200 | 404 = 200) {
  const settings = `${dashboardUrl(env)}/settings/notifications`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex"><title>${title} · RelayRunner</title>
<style>
:root{color-scheme:light dark}
body{margin:0;font:16px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f6f7f9;color:#1b1f24}
main{max-width:440px;margin:12vh auto;padding:0 20px}
h1{font-size:24px;line-height:1.25;margin:0 0 8px}
p{color:#3d454e;margin:0 0 20px}
button{font:inherit;font-weight:600;font-size:15px;background:#1a7f37;color:#fff;border:0;border-radius:8px;padding:12px 20px;cursor:pointer}
a{color:inherit}
@media(prefers-color-scheme:dark){body{background:#0b0d10;color:#e6edf3}p{color:#b4bcc6}button{background:#3fb950;color:#03140a}}
</style></head>
<body><main><h1>${title}</h1>${body}<p><a href="${settings}">Email settings</a></p></main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

const notFound = (env: Env) =>
  page(
    env,
    "This link doesn't work",
    "<p>It may be cut off. You can still turn emails off in your settings.</p>",
    404,
  );

// The user, email type and its name a link's token names, or null for a link that doesn't work.
async function linkOf(env: Env, token: string) {
  const found = await readUnsubscribeToken(env.BETTER_AUTH_SECRET, token);
  const name = found && NAMES[found.type];
  return name ? { ...found, name } : null;
}

export const unsubscribeRoutes = new Hono<AppEnv>()
  .get("/:token", async (c) => {
    const link = await linkOf(c.env, c.req.param("token"));
    if (!link) return notFound(c.env);
    return page(
      c.env,
      `Unsubscribe from ${link.name}?`,
      `<p>You'll stop getting it at this address. Other emails stay as they are.</p>
<form method="post" style="margin-bottom:20px"><button type="submit">Unsubscribe</button></form>`,
    );
  })
  // The button above, and mail clients' one-click unsubscribe, which POSTs
  // "List-Unsubscribe=One-Click" to the List-Unsubscribe URL.
  .post("/:token", async (c) => {
    const link = await linkOf(c.env, c.req.param("token"));
    if (!link) return notFound(c.env);
    await setNotification(createDb(c.env.DB), link.userId, link.type, false);
    return page(
      c.env,
      "You're unsubscribed",
      `<p>You won't get ${link.name} anymore. Turn it back on any time in your settings.</p>`,
    );
  });
