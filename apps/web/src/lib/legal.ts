import { LEGAL_VERSIONS, legalToAgree, type LegalDocument } from "@relayrunner/activity";
import { redirect } from "@tanstack/react-router";
import { api } from "@/lib/api";
import { PRIVACY_URL, TERMS_URL } from "@/lib/instance";
import { cachedSession, forgetSession } from "@/lib/session";

type LegalLink = { label: string; href: string };

/**
 * The documents people agree to, each with its link. A self-hosted dashboard built without one
 * (lib/instance.ts) leaves it out, and never asks anyone to agree to it.
 */
export const LEGAL_LINKS: Partial<Record<LegalDocument, LegalLink>> = {
  ...(TERMS_URL && { terms: { label: "Terms of Service", href: TERMS_URL } }),
  ...(PRIVACY_URL && { privacy: { label: "Privacy Policy", href: PRIVACY_URL } }),
};

/** The documents with a link that this user hasn't agreed to the current version of. */
export function documentsToAgree(user: Parameters<typeof legalToAgree>[0]): LegalDocument[] {
  return legalToAgree(user).filter((document) => LEGAL_LINKS[document]);
}

/**
 * The session, for route guards: null when signed out. Someone signed in who hasn't agreed to the
 * current Terms of Service and Privacy Policy goes to /agree first, and comes back to `href` after.
 * It reads the copy lib/session.ts keeps, so a navigation doesn't wait on the API.
 */
export async function agreedSession(href: string) {
  const session = await cachedSession();
  if (session && documentsToAgree(session.user).length > 0) {
    throw redirect({ to: "/agree", search: { redirect: href } });
  }
  return session;
}

/** Records agreeing to the current versions (POST /api/me/legal), which refreshes the session. */
export async function agreeToLegal() {
  await api("/me/legal", { method: "POST", body: JSON.stringify(LEGAL_VERSIONS) });
  // The guards read the new versions next, instead of sending them back here.
  forgetSession();
}
