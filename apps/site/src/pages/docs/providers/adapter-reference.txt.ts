// /docs/providers/adapter-reference.txt: the adapter reference as Markdown with the agent header.
import { textRoute } from "@/lib/api-reference/endpoints";
import { ADAPTER_REFERENCE } from "@/lib/api-reference/pages";

export const GET = textRoute(ADAPTER_REFERENCE);
