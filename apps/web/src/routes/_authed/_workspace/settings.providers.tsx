import { BILLING_PROVIDER_IDS } from "@relayrunner/providers";
import { createFileRoute, redirect } from "@tanstack/react-router";

// Settings › Providers moved to each provider page's Connection panel. Old links, and sign-ins that
// started here (?boat=connected), land there.
export const Route = createFileRoute("/_authed/_workspace/settings/providers")({
  beforeLoad: ({ search }) => {
    const query = search as Record<string, unknown>;
    const provider = BILLING_PROVIDER_IDS.find((id) => typeof query[id] === "string");
    if (!provider) throw redirect({ to: "/providers", replace: true });
    throw redirect({
      to: "/providers/$provider",
      params: { provider },
      search: { view: "connection", [provider]: query[provider] },
      replace: true,
    });
  },
});
