import { escapeHtml, renderEmailCard, strong, type RenderedEmail } from "./card.ts";

/**
 * Tells a workspace's owners and admins that auto top-up couldn't charge the saved card and has
 * turned itself off, so partner runners stop once the balance runs out.
 */
export function renderAutoTopUpFailedEmail(ctx: {
  workspace: string;
  kind: "declined" | "action_required";
  /** Stripe's reason for a decline. */
  message: string;
  balanceUrl: string;
}): RenderedEmail {
  const confirm = ctx.kind === "action_required";
  const title = confirm
    ? "Your bank asked you to confirm an auto top-up"
    : "Auto top-up couldn't charge your card";
  const what = confirm
    ? "Your bank wants you to confirm the payment yourself, so the charge didn't go through."
    : `The charge was declined: ${ctx.message}`;
  const next = confirm
    ? "Add funds once from the Balance page to confirm the card with your bank, then turn auto top-up back on."
    : "Save another card, or fix this one with your bank, then turn auto top-up back on.";
  const lead = `Auto top-up for ${ctx.workspace} tried to add to the balance.`;
  return renderEmailCard({
    subject: `Auto top-up is off for ${ctx.workspace}`,
    preheader: `${what} Auto top-up is now off.`,
    eyebrow: "Balance",
    title,
    bodyHtml: [
      `Auto top-up for ${strong(ctx.workspace)} tried to add to the balance. ${escapeHtml(what)}`,
      "<br><br>",
      `Auto top-up is now off. Jobs on partner runners stop once the balance runs out. ${escapeHtml(next)}`,
    ].join(""),
    text: [
      title,
      "",
      `${lead} ${what}`,
      `Auto top-up is now off. Jobs on partner runners stop once the balance runs out. ${next}`,
      "",
      `Open Balance: ${ctx.balanceUrl}`,
    ].join("\n"),
    cta: { url: ctx.balanceUrl, label: "Open Balance →" },
  });
}
