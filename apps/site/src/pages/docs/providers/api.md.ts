// /docs/providers/api.md: the API reference page as Markdown (src/lib/api-reference/to-markdown.ts).
import { markdownRoute } from "@/lib/api-reference/endpoints";
import { PROVIDER_API_REFERENCE } from "@/lib/api-reference/pages";

export const GET = markdownRoute(PROVIDER_API_REFERENCE);
