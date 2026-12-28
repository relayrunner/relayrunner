/*
 * The .md and .txt versions of an API reference page, as Astro endpoint handlers
 * (src/pages/docs/reference/api/routes.md.ts and the others beside it).
 */
import type { APIRoute } from "astro";
import { docsEntries, textPage } from "../agent-docs";
import type { ApiReferencePage } from "./pages";
import { referenceMarkdown } from "./to-markdown";

export const markdownRoute =
  (page: ApiReferencePage): APIRoute =>
  ({ site }) =>
    new Response(referenceMarkdown(page, site!), {
      headers: { "Content-Type": "text/markdown; charset=utf-8" },
    });

export const textRoute =
  (page: ApiReferencePage): APIRoute =>
  async ({ site }) =>
    new Response(
      textPage(
        page.title,
        `/${page.id}`,
        referenceMarkdown(page, site!),
        await docsEntries(),
        site!,
      ),
      {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      },
    );
