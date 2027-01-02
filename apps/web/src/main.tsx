import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { startAnalytics } from "./lib/analytics";
import { queryClient } from "./lib/query";
import { getRouter } from "./router";
import "./styles.css";

startAnalytics();
const router = getRouter();

// Download the requested page alongside the session and workspace checks. Only its
// code can start early. The router still runs the guards before any page reads.
if (document.getElementById("dashboard-preload")) {
  const [routes] = router.getMatchedRoutes(
    location.pathname === "/" ? "/overview" : location.pathname,
  );
  for (const route of routes) void router.loadRouteChunk(route)?.catch(() => {});
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
