import { createFileRoute, redirect } from "@tanstack/react-router";

// The console opens on its listing.
export const Route = createFileRoute("/_authed/_workspace/provider/")({
  beforeLoad: ({ search }) => {
    throw redirect({ to: "/provider/listing", search, replace: true });
  },
});
