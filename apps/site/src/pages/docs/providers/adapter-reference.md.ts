// /docs/providers/adapter-reference.md: the adapter reference as Markdown.
import { markdownRoute } from "@/lib/api-reference/endpoints";
import { ADAPTER_REFERENCE } from "@/lib/api-reference/pages";

export const GET = markdownRoute(ADAPTER_REFERENCE);
