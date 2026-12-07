import { createFileRoute, redirect } from "@tanstack/react-router";

// The console opens on its listing.
export const Route = createFileRoute("/_authed/_workspace/provider/$provider/")({
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/provider/$provider/listing", params, replace: true });
  },
});
