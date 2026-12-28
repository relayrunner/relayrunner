// /docs/providers/api.txt: the API reference page as Markdown with the agent header.
import { textRoute } from "@/lib/api-reference/endpoints";
import { PROVIDER_API_REFERENCE } from "@/lib/api-reference/pages";

export const GET = textRoute(PROVIDER_API_REFERENCE);
