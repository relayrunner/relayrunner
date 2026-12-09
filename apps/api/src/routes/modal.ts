import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "@relayrunner/errors";
import type { AppEnv } from "../app.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { requireManager } from "../auth/roles.ts";
import { requireFlag } from "../flags.ts";
import { connectionChanged } from "../providers/routes/connection-activity.ts";
import {
  hasModalConnection,
  listModal,
  MAX_SANDBOXES_LIMIT,
  modalConnectionView,
  removeModalConnection,
  saveModalConnection,
} from "../providers/connections/modal-connection.ts";

const SaveBody = z.object({
  // Modal token ids look like `ak-…` and secrets like `as-…`.
  tokenId: z.string().trim().min(4).max(200),
  // Blank keeps the saved secret.
  tokenSecret: z.string().trim().max(200).optional(),
  environment: z.string().trim().max(100).optional(),
  // A Modal Image name or id (`im-…`) in the account, or a registry tag. Blank: GitHub's runner image.
  image: z.string().trim().max(300).optional(),
  // Where image points; left out, it's read from the text (a `/` or `:` means a registry tag).
  imageSource: z.enum(["modal", "registry"]).optional(),
  maxSandboxes: z.number().int().min(1).max(MAX_SANDBOXES_LIMIT),
});

function listed(result: Awaited<ReturnType<typeof listModal>>) {
  if (!result) throw new AppError("INVALID_REQUEST", { message: "Connect Modal first." });
  if (!result.ok) throw new AppError(result.error, { message: result.message });
  return { items: result.items };
}

// The Modal provider page's Connection tab: the workspace's own Modal account, which the Router's
// Modal step starts sandboxes in. Behind the `provider-modal` flag. Any member can look; owners and admins change it.
export const modalRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWorkspace, requireFlag("provider-modal"))
  .get("/", async (c) => c.json(await modalConnectionView(c.env, c.var.db, c.var.workspace.id)))
  .use("*", requireManager)
  // What the saved token can see, to pick from: its environments, and the Images published under a
  // name in an environment (?environment=, else the saved one). Managers only, since it reads the
  // workspace's Modal account.
  .get("/environments", async (c) =>
    c.json(listed(await listModal(c.env, c.var.db, c.var.workspace.id, "environments"))),
  )
  .get("/images", async (c) =>
    c.json(
      listed(
        await listModal(c.env, c.var.db, c.var.workspace.id, "images", c.req.query("environment")),
      ),
    ),
  )
  .put("/", async (c) => {
    const parsed = SaveBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      throw new AppError("INVALID_REQUEST", {
        message: `Check the token id, and keep the sandbox limit between 1 and ${MAX_SANDBOXES_LIMIT}.`,
      });
    const { tokenId, tokenSecret, environment, image, imageSource, maxSandboxes } = parsed.data;
    const had = await hasModalConnection(c.var.db, c.var.workspace.id);
    const result = await saveModalConnection(c.env, c.var.db, c.var.workspace.id, c.var.user!.id, {
      tokenId,
      tokenSecret: tokenSecret || null,
      environment: environment || null,
      image: image || null,
      imageSource: imageSource ?? null,
      maxSandboxes,
    });
    if (!result.ok) throw new AppError(result.error, { message: result.message });
    if (!had) await connectionChanged(c, "modal", "connected");
    else if (tokenSecret) await connectionChanged(c, "modal", "replaced");
    return c.json(result.view);
  })
  .delete("/", async (c) => {
    const had = await hasModalConnection(c.var.db, c.var.workspace.id);
    await removeModalConnection(c.var.db, c.var.workspace.id);
    if (had) await connectionChanged(c, "modal", "removed");
    return c.json(await modalConnectionView(c.env, c.var.db, c.var.workspace.id));
  });
