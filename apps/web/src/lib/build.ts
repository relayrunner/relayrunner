import { BUILD_HEADER } from "@/lib/build-header";

/**
 * Which build of the dashboard this tab runs, and whether a deploy has replaced it. The page and the
 * Worker each carry their build's id (vite.config.ts), and the Worker puts its own on every API
 * answer (worker/index.ts).
 */
let replaced = false;

/** Notes the live build from an API answer. The latest answer counts, so a rollback does too. */
export function noteBuild(response: Response) {
  const live = response.headers.get(BUILD_HEADER);
  const mine = document.querySelector<HTMLMetaElement>('meta[name="dashboard-build"]')?.content;
  if (live && mine) replaced = live !== mine;
}

/**
 * Whether going to `to` should load the page from the server, which brings the new build. Only for
 * another page: a filter or a panel stays in the tab, along with whatever is open on it.
 */
export const loadsNewBuild = (from: string, to: string) => replaced && from !== to;
