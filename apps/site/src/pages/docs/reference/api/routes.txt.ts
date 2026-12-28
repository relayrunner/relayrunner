// /docs/reference/api/routes.txt: the API reference page as Markdown with the agent header.
import { textRoute } from "@/lib/api-reference/endpoints";
import { AGENT_API_REFERENCE } from "@/lib/api-reference/pages";

export const GET = textRoute(AGENT_API_REFERENCE);
