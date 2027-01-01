import { escapeHtml, renderEmailCard, type RenderedEmail } from "./card.ts";

/** One alert's sentence, with the issue it's about. */
export type HealthLine = {
  /** The health issue's key, the same for every email about it. */
  key: string;
  /** What broke, such as "The syncRunnerReleases cron task". */
  name: string;
  /** What broke, for how long, and what it holds up; Slack gets the same sentence. */
  text: string;
  /** Relay jobs no runner got, often because GitHub isn't handing them out: not our work failing. */
  stuckRelays?: true;
};

const failingTitle = (line: HealthLine) =>
  line.stuckRelays ? "Relay jobs are stuck" : `${line.name} keeps failing`;

/**
 * Operator alert from apps/api/src/operator/health-issues.ts: RelayRunner's own background work
 * that keeps failing (`lines`), which an operator has to fix, or one that works again (`cleared`).
 * Stuck relay jobs come the same way, without the words that blame our own work.
 * One failing thing is named in the subject, so its reminders and its "works again" reply land in
 * one conversation.
 */
export function renderHealthAlertEmail(
  ctx: { lines: HealthLine[] } | { cleared: HealthLine },
): RenderedEmail {
  if ("cleared" in ctx) {
    const { key, name, text, stuckRelays } = ctx.cleared;
    return renderEmailCard({
      subject: `[health] ${failingTitle(ctx.cleared)}`,
      preheader: text,
      eyebrow: "Health",
      title: stuckRelays ? "Relay jobs are starting again" : `${name} works again`,
      bodyHtml: escapeHtml(text),
      text,
      footNoteHtml: "Internal alert for RelayRunner operators.",
      thread: { scope: "health", ids: [key], reply: true },
    });
  }
  const { lines } = ctx;
  const [only] = lines.length === 1 ? lines : [];
  const title = only ? failingTitle(only) : `${lines.length} things keep failing`;
  const intro =
    "Our own background work keeps failing and needs a fix. The API Worker's logs have the full errors.";
  const relays = lines.filter((line) => line.stuckRelays);
  const ours = lines.filter((line) => !line.stuckRelays);
  const texts = [...relays, ...ours].map(({ text }) => text);
  // The intro is only about the lines after it.
  const body = ours.length ? texts.toSpliced(relays.length, 0, intro) : texts;
  return renderEmailCard({
    subject: `[health] ${title}`,
    preheader: texts[0] ?? intro,
    eyebrow: "Health",
    title,
    bodyHtml: body.map(escapeHtml).join("<br><br>"),
    text: body.join("\n\n"),
    footNoteHtml: "Internal alert for RelayRunner operators.",
    thread: { scope: "health", ids: lines.map(({ key }) => key) },
  });
}
