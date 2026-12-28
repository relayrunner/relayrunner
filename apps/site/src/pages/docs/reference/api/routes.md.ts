// /docs/reference/api/routes.md: the API reference page as Markdown (src/lib/api-reference/to-markdown.ts).
import { markdownRoute } from "@/lib/api-reference/endpoints";
import { AGENT_API_REFERENCE } from "@/lib/api-reference/pages";

export const GET = markdownRoute(AGENT_API_REFERENCE);
