import { escapeHtml, renderEmailCard, strong, type RenderedEmail } from "./card.ts";

/**
 * Asks whoever reads an address to confirm it before a workspace's emails go there. They may not
 * know the sender, so it names the account by its email address and no text that person wrote.
 */
export function renderConfirmEmailEmail(ctx: {
  /** The account's own address. */
  account: string;
  confirmUrl: string;
}): RenderedEmail {
  const title = "Confirm this email address";
  const next = "Confirm it to start getting them. The link works for a day.";
  const ignore = "If you don't know this account, ignore this email and nothing else will come.";
  return renderEmailCard({
    subject: "Confirm this address for RelayRunner emails",
    preheader: `${ctx.account} wants to send RelayRunner workspace emails here.`,
    title,
    bodyHtml: `The RelayRunner account ${strong(ctx.account)} wants to send its workspace emails to this address, such as alerts and the weekly CI digest. ${escapeHtml(next)}`,
    text: [
      title,
      "",
      `The RelayRunner account ${ctx.account} wants to send its workspace emails to this address, such as alerts and the weekly CI digest. ${next}`,
      "",
      `Confirm address: ${ctx.confirmUrl}`,
      "",
      ignore,
    ].join("\n"),
    cta: { url: ctx.confirmUrl, label: "Confirm address →" },
    footNoteHtml: escapeHtml(ignore),
  });
}
