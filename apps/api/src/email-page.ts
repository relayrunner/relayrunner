import { dashboardUrl } from "./email.ts";
import type { Env } from "./env.ts";

/** A small page a link in an email opens, for someone who may not be signed in. Escape `body`. */
export function emailPage(env: Env, title: string, body: string, status: 200 | 404 = 200) {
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
