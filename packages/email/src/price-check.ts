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

/**
 * A stable reference shared by a provider's "stopped reading" and "read again" emails, so mail
 * clients put the second in the same conversation as the first instead of starting a new one.
 */
const priceThreadId = (id: string) => `<price-check.${id}@relayrunner.dev>`;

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

/**
 * Operator alert from the daily price check (apps/api/src/providers/prices/price-check.ts): prices that
 * changed on a provider's page, waiting for approval; prices a provider's own price file changed,
 * already applied; and pages that stopped reading, each with what was read, the error, when it last
 * read and a link to that provider's Pricing page.
 */
export function renderPriceCheckEmail(ctx: {
  /** Names and prices as shown, such as "Depot linux" and "$0.003/min". Waiting for approval. */
  changes: Change[];
  /** Changes from a provider's own price file that already apply. */
  applied: Change[];
  failures: PriceFailure[];
  /** Pages that read again after they stopped reading. */
  recovered?: PriceRecovery[];
  pricesUrl: string;
}): RenderedEmail {
  const { changes, applied, failures, recovered = [] } = ctx;
  if (!changes.length && !applied.length && !failures.length && recovered.length)
    return renderRecoveredEmail(recovered);
  const sections: { text: string[]; html: string[] }[] = [];
  const plain = (lines: string[]) => ({ text: lines, html: lines.map(escapeHtml) });
  if (changes.length)
    sections.push(
      plain([
        "Waiting for your approval. Jobs keep their current price until you approve these:",
        ...changes.map(changeLine),
      ]),
    );
  if (applied.length)
    sections.push(
      plain(["Applied from the providers' own price files:", ...applied.map(changeLine)]),
    );
  sections.push(...failures.map(failureLines));
  if (recovered.length)
    sections.push({
      text: [
        "Reading again:",
        ...recovered.map(({ name, consoleUrl }) => `${name}: ${consoleUrl}`),
      ],
      html: ["Reading again:", ...recovered.map(({ name, consoleUrl }) => link(consoleUrl, name))],
    });

  const count = changes.length + applied.length;
  const [only] = failures.length === 1 && !count ? failures : [];
  const title = count
    ? `${count === 1 ? "1 price" : `${count} prices`} changed`
    : only
      ? `${only.name}'s prices stopped reading`
      : `${failures.length} price pages stopped reading`;
  const intro = count
    ? "The daily price check found new prices."
    : "The price check couldn't read a provider's prices, so price changes there go unnoticed until it's fixed.";
  // One broken page: straight to its Pricing page, which shows the error and can check again.
  const cta = only
    ? { url: only.consoleUrl, label: `Open ${only.name} pricing →` }
    : { url: ctx.pricesUrl, label: "Review prices →" };
  const email = renderEmailCard({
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
  });
  return { ...email, headers: threadHeaders([...failures, ...recovered]) };
}

/** References each provider's conversation, so its later "read again" email joins it. */
function threadHeaders(
  providers: { id: string }[],
  reply = false,
): Record<string, string> | undefined {
  if (!providers.length) return undefined;
  const references = providers.map(({ id }) => priceThreadId(id)).join(" ");
  return reply && providers.length === 1
    ? { "In-Reply-To": references, References: references }
    : { References: references };
}

/**
 * Only pages that read again. One page answers its "stopped reading" email: same subject after
 * "Re:" and the same reference, so Gmail and other clients show it in that conversation.
 */
function renderRecoveredEmail(recovered: PriceRecovery[]): RenderedEmail {
  const [only] = recovered.length === 1 ? recovered : [];
  const title = only
    ? `${only.name}'s prices read again`
    : `${recovered.length} price pages read again`;
  const intro = only
    ? `The price check reads ${only.name}'s prices again, so it catches price changes there.`
    : "The price check reads these providers' prices again, so it catches price changes there.";
  const email = renderEmailCard({
    subject: only ? `Re: [prices] ${only.name}'s prices stopped reading` : `[prices] ${title}`,
    preheader: intro,
    eyebrow: "Prices",
    title,
    bodyHtml: [
      escapeHtml(intro),
      ...(only
        ? []
        : [recovered.map(({ name, consoleUrl }) => link(consoleUrl, name)).join("<br>")]),
    ].join("<br><br>"),
    text: [intro, ...recovered.map(({ name, consoleUrl }) => `${name}: ${consoleUrl}`)].join(
      "\n\n",
    ),
    ...(only && { cta: { url: only.consoleUrl, label: `Open ${only.name} pricing →` } }),
    footNoteHtml: "Internal alert for RelayRunner operators.",
  });
  return { ...email, headers: threadHeaders(recovered, true) };
}
