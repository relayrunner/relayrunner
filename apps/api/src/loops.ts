/**
 * Adds people who sign up to Loops (loops.so), where campaign email (product updates, launches) is
 * written and sent. Transactional email stays on Cloudflare Email Sending (src/email.ts).
 *
 * Only the contact is sent: email, first name and our user id, so Loops can match later updates.
 * `subscribed` is never sent, so someone who unsubscribed in Loops stays unsubscribed. Like
 * sendEmail it never throws: without LOOPS_API_KEY (local dev, tests, previews) it does nothing,
 * and a failed call only logs, so sign-in never fails because of Loops.
 */
import type { Env } from "./env.ts";
import { log } from "./log.ts";

const LOOPS_UPDATE_CONTACT_URL = "https://app.loops.so/api/v1/contacts/update";

export type LoopsContact = { id: string; email: string; name?: string | null };

/** The first word of a GitHub display name, which can be a login or empty. */
export function firstName(name: string | null | undefined) {
  return name?.trim().split(/\s+/)[0] || undefined;
}

/**
 * Creates the contact, or updates it when it exists (by user id, then email), tagged
 * `source: "signup"`.
 */
export async function addLoopsContact(
  env: Pick<Env, "LOOPS_API_KEY">,
  contact: LoopsContact,
  fetcher: typeof fetch = fetch,
) {
  if (!env.LOOPS_API_KEY) return;
  try {
    const response = await fetcher(LOOPS_UPDATE_CONTACT_URL, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${env.LOOPS_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: contact.email,
        userId: contact.id,
        firstName: firstName(contact.name),
        source: "signup",
      }),
    });
    if (!response.ok) {
      log.error("loops.contact_failed", "Loops contact not added", {
        status: response.status,
        body: (await response.text().catch(() => "")).slice(0, 300),
      });
      return;
    }
    log.info("loops.contact_added", "Loops contact added");
  } catch (error) {
    log.error("loops.contact_failed", "Loops contact not added", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
