/**
 * GET /api/runner-config/:label: a leased machine reads its runner's JIT config, once, with the
 * token its start script was given (src/providers/compute/jit-config-source.ts). Every wrong, used
 * or expired token gets the same 404.
 */
import { AppError } from "@relayrunner/errors";
import { sandboxOfLabels } from "@relayrunner/providers/sandbox";
import { Hono } from "hono";
import type { AppEnv } from "../../app.ts";
import { isConfigToken } from "../compute/jit-config-source.ts";

export const runnerConfigRoutes = new Hono<AppEnv>().get("/:label", async (c) => {
  const label = c.req.param("label");
  const token = /^Bearer (\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  // Checked before the label's object is called, so a made-up label or token never wakes one.
  const config =
    isConfigToken(token) && sandboxOfLabels([label])
      ? await c.env.PROVIDER_RUNNER?.getByName(label).takeJitConfig(token)
      : null;
  if (!config) throw new AppError("NOT_FOUND");
  return c.text(config, 200, { "cache-control": "no-store" });
});
