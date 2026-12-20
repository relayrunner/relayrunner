import { createFileRoute, redirect } from "@tanstack/react-router";

// The balance moved to Billing. Old links, emails and Stripe returns land there, keeping
// ?session_id= or ?setup_session_id= so the page still confirms the payment or saved card.
export const Route = createFileRoute("/_authed/_workspace/settings/balance")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { session_id?: string; setup_session_id?: string } => ({
    ...(typeof search.session_id === "string" && { session_id: search.session_id }),
    ...(typeof search.setup_session_id === "string" && {
      setup_session_id: search.setup_session_id,
    }),
  }),
  beforeLoad: ({ search }) => {
    throw redirect({ to: "/billing", search, replace: true });
  },
});
