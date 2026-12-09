import type { Context } from "hono";
import type { AppEnv } from "../../app.ts";
import { recordChange } from "../../auth/changes.ts";
import type { ConnectionChange } from "../connections/provider-connections.ts";

/** Notes in Activity that a provider account was connected, its token replaced, or removed. */
export async function connectionChanged(
  c: Context<AppEnv>,
  provider: string,
  change: ConnectionChange | null,
) {
  if (change)
    await recordChange(c, c.var.workspace.id, {
      type: "settings.provider_connection",
      data: { provider, change },
    });
}
