import { escapeHtml, renderEmailCard, type RenderedEmail } from "./card.ts";

/**
 * Operator alert from apps/api/src/operator/health-issues.ts: RelayRunner's own background work
 * that keeps failing, which an operator has to fix. Each line says what broke, for how long, and
 * what it holds up; Slack gets the same lines.
 */
export function renderHealthAlertEmail(ctx: { lines: string[] }): RenderedEmail {
  const count = ctx.lines.length;
  const title = `${count === 1 ? "1 thing keeps" : `${count} things keep`} failing`;
  const intro =
    "Our own background work keeps failing and needs a fix. The API Worker's logs have the full errors.";
  return renderEmailCard({
    subject: `[health] ${title}`,
    preheader: ctx.lines[0] ?? intro,
    eyebrow: "Health",
    title,
    bodyHtml: `${escapeHtml(intro)}<br><br>${ctx.lines.map(escapeHtml).join("<br><br>")}`,
    text: [intro, "", ...ctx.lines].join("\n"),
    footNoteHtml: "Internal alert for RelayRunner operators.",
  });
}
