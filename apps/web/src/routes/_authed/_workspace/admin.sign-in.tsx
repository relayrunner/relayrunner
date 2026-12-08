import { createFileRoute, redirect } from "@tanstack/react-router";

// Cloudflare Access guards /admin, so loading this page signs an operator in to Access first, then
// sends them back to the page they came from (`to`, a path on this site). Operator pages outside
// /admin, such as another provider's console, call /api/admin and come here when that sign-in ends
// (signInToAccess in lib/api.ts).
type Search = { to?: string };

// Only a path on this origin: "/x", never "//host" or "/\host".
const samePath = (to: unknown) =>
  typeof to === "string" && to.startsWith("/") && !/^\/[/\\]/.test(to) ? to : undefined;

export const Route = createFileRoute("/_authed/_workspace/admin/sign-in")({
  validateSearch: (search: Record<string, unknown>): Search => ({ to: samePath(search.to) }),
  beforeLoad: ({ search }) => {
    throw redirect({ href: search.to ?? "/admin/jobs", replace: true });
  },
});
