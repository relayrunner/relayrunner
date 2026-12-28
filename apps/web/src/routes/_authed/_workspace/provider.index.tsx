import { createFileRoute, redirect } from "@tanstack/react-router";

// /provider opens the console of the provider this workspace speaks for, on its listing.
export const Route = createFileRoute("/_authed/_workspace/provider/")({
  beforeLoad: ({ context }) => {
    const provider = context.current.provider;
    if (!provider) throw redirect({ to: "/overview", replace: true });
    throw redirect({ to: "/provider/$provider/listing", params: { provider }, replace: true });
  },
});
