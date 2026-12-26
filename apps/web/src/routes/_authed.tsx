import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { identifyUser } from "@/lib/analytics";
import { restoreFlags } from "@/lib/flags";
import { agreedSession } from "@/lib/legal";
import { restoreSession } from "@/lib/session";
import { setTimeZone } from "@/lib/time-zone";

// Pathless layout: every route under routes/_authed/ requires a session.
// It also requires agreeing to the current Terms of Service and Privacy Policy (routes/agree.tsx).
// routes/_authed/_workspace/ additionally requires an active workspace.
export const Route = createFileRoute("/_authed")({
  beforeLoad: async ({ location }) => {
    if (import.meta.env.SAMPLE_DATA) {
      const { SAMPLE_USER } = await import("@/lib/sample/people");
      return { user: SAMPLE_USER, session: null };
    }
    restoreSession();
    restoreFlags();
    const session = await agreedSession(location.href);
    if (!session) {
      throw redirect({ to: "/login", search: { redirect: location.href } });
    }
    identifyUser(session.user);
    setTimeZone(session.user.timeZone);
    return { user: session.user, session };
  },
  // Nothing until the guards are done: a skeleton shown here would stay up, over the sidebar, until
  // the page inside has loaded too. The first load draws the app's frame meanwhile (AppPending).
  pendingMs: Infinity,
  component: Outlet,
});
