import { LEGAL_LINKS } from "@/lib/legal";

/**
 * "By signing in, you agree to the Terms of Service and Privacy Policy." under a sign-in button.
 * Nothing when the dashboard was built without either document (lib/instance.ts).
 */
export function LegalNotice({ action }: { action: string }) {
  const links = Object.values(LEGAL_LINKS).map(({ label, href }) => (
    <a key={href} className="underline underline-offset-2" href={href}>
      {label}
    </a>
  ));
  if (links.length === 0) return null;
  return (
    <p className="text-center text-xs text-muted-foreground">
      By {action}, you agree to the {links[0]}
      {links[1] && <> and {links[1]}</>}.
    </p>
  );
}
