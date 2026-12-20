import { code, escapeHtml, link, renderEmailCard, strong, type RenderedEmail } from "./card.ts";

type Change = { name: string; price: string; from: string };

/** A provider's price page or file the check couldn't read. */
export type PriceFailure = {
  name: string;
  /** The provider's id, such as "groundbox". */
  id: string;
  /** What the check read. */
  url: string;
  error: string;
  /** When the last read that worked was, as shown, such as "2026-12-10 06:30 UTC". */
  lastRead: string;
  /** The provider's Pricing page in the console, where Check now reads it again. */
  consoleUrl: string;
};

/** A price page or file that reads again after it stopped reading. */
export type PriceRecovery = {
  name: string;
  id: string;
  /** The provider's Pricing page in the console. */
  consoleUrl: string;
};

/** A provider's runs-on labels that jobs used but its price file doesn't price. */
export type UnpricedLabelsNews = {
  name: string;
  labels: string[];
};

const stoppedReading = (name: string) => `${name}'s prices stopped reading`;

const changeLine = ({ name, price, from }: Change) => `${name}: ${price} from ${from}`;

/** A failure as text lines, and as the same lines in HTML. */
function failureLines(failure: PriceFailure): { text: string[]; html: string[] } {
  const { name, id, url, error, lastRead, consoleUrl } = failure;
  return {
    text: [
      `${name} (${id}) couldn't be read: ${error}`,
      `Checked: ${url}`,
      `Last read: ${lastRead}`,
      `Open its Pricing page: ${consoleUrl}`,
    ],
    html: [
      `${strong(name)} (${code(id)}) couldn't be read: ${escapeHtml(error)}`,
      `Checked: ${link(url, url)}`,
      `Last read: ${escapeHtml(lastRead)}`,
      link(consoleUrl, "Open its Pricing page"),
    ],
  };
}

type PriceCheckEmail = {
  /**
   * Names and prices as shown, such as "Depot linux" and "$0.003/min": prices that held a price
   * file's read, waiting for approval.
   */
  held: Change[];
  /** Prices a provider's page or version 1 file shows that differ from ours. Alerts only. */
  drift: Change[];
  failures: PriceFailure[];
  /** Labels jobs used in the last day that the provider's own price file doesn't price. */
  unpriced?: UnpricedLabelsNews[];
  pricesUrl: string;
};

/**
 * Operator alert from the daily price check (apps/api/src/providers/prices/price-check.ts): price
 * file reads held for approval because a price moved more than 2x; prices a provider's page or
 * version 1 file shows that differ from ours, which only a change to our copy applies; and pages
 * that stopped reading, each with what was read, the error, when it last
 * read and a link to that provider's Pricing page. A page that reads again (`recovered`) gets a
 * reply in its "stopped reading" conversation.
 */
export function renderPriceCheckEmail(
  ctx: PriceCheckEmail | { recovered: PriceRecovery },
): RenderedEmail {
  if ("recovered" in ctx) return renderRecoveredEmail(ctx.recovered);
  const { held, drift, failures, unpriced = [] } = ctx;
  const sections: { text: string[]; html: string[] }[] = [];
  const plain = (lines: string[]) => ({ text: lines, html: lines.map(escapeHtml) });
  if (held.length)
    sections.push(
      plain([
        "A price file moved these more than 2x, so its read waits for your approval. Jobs keep their current price until you approve:",
        ...held.map(changeLine),
      ]),
    );
  if (drift.length)
    sections.push(
      plain([
        "The provider's page or file shows these, which differ from our prices. Jobs keep our price: to change it, fix our copy (providers/catalog/<id>/prices.json) with a PR, or dismiss these:",
        ...drift.map(changeLine),
      ]),
    );
  sections.push(...failures.map(failureLines));
  if (unpriced.length)
    sections.push(
      plain([
        "Labels jobs used in the last day that the provider's price file doesn't price, by name or by machine, so those jobs went unpriced:",
        ...unpriced.map(({ name, labels }) => `${name}: ${labels.join(", ")}`),
      ]),
    );

  const count = held.length + drift.length;
  const [only] = failures.length === 1 && !count ? failures : [];
  const onlyUnpriced = !count && !failures.length && unpriced.length > 0;
  const unpricedCount = unpriced.reduce((sum, { labels }) => sum + labels.length, 0);
  const title = count
    ? `${count === 1 ? "1 price" : `${count} prices`} to look at`
    : onlyUnpriced
      ? `${unpricedCount === 1 ? "1 label" : `${unpricedCount} labels`} without a listed price`
      : only
        ? stoppedReading(only.name)
        : `${failures.length} price pages stopped reading`;
  const intro = count
    ? "The daily price check found prices that differ from ours."
    : onlyUnpriced
      ? "Jobs asked for labels their provider's price file doesn't price, so what they cost isn't counted."
      : "The price check couldn't read a provider's prices, so price changes there go unnoticed until it's fixed.";
  // One broken page: straight to its Pricing page, which shows the error and can check again.
  const cta = only
    ? { url: only.consoleUrl, label: `Open ${only.name} pricing →` }
    : { url: ctx.pricesUrl, label: "Review prices →" };
  return renderEmailCard({
    subject: `[prices] ${title}`,
    preheader: intro,
    eyebrow: "Prices",
    title,
    bodyHtml: [escapeHtml(intro), ...sections.map(({ html }) => html.join("<br>"))].join(
      "<br><br>",
    ),
    text: [
      intro,
      ...sections.map(({ text }) => text.join("\n")),
      `Review prices: ${ctx.pricesUrl}`,
    ].join("\n\n"),
    cta,
    footNoteHtml: "Internal alert for RelayRunner operators.",
    thread: { scope: "price-check", ids: failures.map(({ id }) => id) },
  });
}

/** Answers the page's "stopped reading" email: same subject after "Re: ", same reference. */
function renderRecoveredEmail({ name, id, consoleUrl }: PriceRecovery): RenderedEmail {
  const intro = `The price check reads ${name}'s prices again, so it catches price changes there.`;
  return renderEmailCard({
    subject: `[prices] ${stoppedReading(name)}`,
    preheader: intro,
    eyebrow: "Prices",
    title: `${name}'s prices read again`,
    bodyHtml: escapeHtml(intro),
    text: intro,
    cta: { url: consoleUrl, label: `Open ${name} pricing →` },
    footNoteHtml: "Internal alert for RelayRunner operators.",
    thread: { scope: "price-check", ids: [id], reply: true },
  });
}
