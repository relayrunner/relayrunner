import type { Context } from "hono";
import type { AppEnv } from "../../app.ts";
import { recordChange } from "../../auth/changes.ts";
import { type Db, schema } from "../../db/index.ts";
import { byConnection } from "../connections/provider-sync.ts";

type ConnectionChange = "connected" | "replaced" | "removed";

/** Notes in Activity that a provider account was connected, its token replaced, or removed. */
export function connectionChanged(c: Context<AppEnv>, provider: string, change: ConnectionChange) {
  return recordChange(c, c.var.workspace.id, {
    type: "settings.provider_connection",
    data: { provider, change },
  });
}

/** Whether the workspace has a saved token for `provider`, so a save knows connect from replace. */
export async function hasProviderConnection(db: Db, workspaceId: string, provider: string) {
  const [row] = await db
    .select({ provider: schema.providerConnection.provider })
    .from(schema.providerConnection)
    .where(byConnection(schema.providerConnection, workspaceId, provider))
    .limit(1);
  return !!row;
}
