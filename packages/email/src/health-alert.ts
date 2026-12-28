import { escapeHtml, renderEmailCard, type RenderedEmail } from "./card.ts";

/** One alert's sentence, with the issue it's about. */
export type HealthLine = {
  /** The health issue's key, the same for every email about it. */
  key: string;
  /** What broke, such as "The syncRunnerReleases cron task". */
  name: string;
  /** What broke, for how long, and what it holds up; Slack gets the same sentence. */
  text: string;
};

const failingTitle = (what: string, many: boolean) => `${what} ${many ? "keep" : "keeps"} failing`;

/**
 * Operator alert from apps/api/src/operator/health-issues.ts: RelayRunner's own background work
 * that keeps failing (`lines`), which an operator has to fix, or one that works again (`cleared`).
 * One failing thing is named in the subject, so its reminders and its "works again" reply land in
 * one conversation.
 */
export function renderHealthAlertEmail(
  ctx: { lines: HealthLine[] } | { cleared: HealthLine },
): RenderedEmail {
  if ("cleared" in ctx) {
    const { key, name, text } = ctx.cleared;
    return renderEmailCard({
      subject: `[health] ${failingTitle(name, false)}`,
      preheader: text,
      eyebrow: "Health",
      title: `${name} works again`,
      bodyHtml: escapeHtml(text),
      text,
      footNoteHtml: "Internal alert for RelayRunner operators.",
      thread: { scope: "health", ids: [key], reply: true },
    });
  }
  const { lines } = ctx;
  const [only] = lines.length === 1 ? lines : [];
  const title = failingTitle(only?.name ?? `${lines.length} things`, !only);
  const intro =
    "Our own background work keeps failing and needs a fix. The API Worker's logs have the full errors.";
  const texts = lines.map(({ text }) => text);
  return renderEmailCard({
    subject: `[health] ${title}`,
    preheader: texts[0] ?? intro,
    eyebrow: "Health",
    title,
    bodyHtml: [intro, ...texts].map(escapeHtml).join("<br><br>"),
    text: [intro, "", ...texts].join("\n"),
    footNoteHtml: "Internal alert for RelayRunner operators.",
    thread: { scope: "health", ids: lines.map(({ key }) => key) },
  });
}
