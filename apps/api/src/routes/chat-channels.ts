import { CHAT_ALERT_IDS } from "@relayrunner/email/catalog";
import { AppError } from "@relayrunner/errors";
import { Hono } from "hono";
import { z } from "zod";
import {
  addChatChannel,
  listChatChannels,
  pauseChatChannel,
  removeChatChannel,
  setChatAlerts,
  testChatChannel,
} from "../alerts/chat-channels.ts";
import { findTelegramChats } from "../alerts/telegram-chats.ts";
import type { AppEnv } from "../app.ts";
import { recordChange } from "../auth/changes.ts";
import { requireManager } from "../auth/roles.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";

const Alerts = z.array(z.enum(CHAT_ALERT_IDS)).min(1).max(CHAT_ALERT_IDS.length);
const Secret = z.string().trim().min(1).max(500);
const AddBody = z.object({
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("telegram"), token: Secret, chat: Secret }),
    z.object({ kind: z.literal("slack"), url: Secret }),
    z.object({ kind: z.literal("discord"), url: Secret }),
  ]),
  alerts: Alerts,
});
const AlertsBody = z.object({ alerts: Alerts });
const TokenBody = z.object({ token: Secret });

async function bodyOf<T>(schema: z.ZodType<T>, json: Promise<unknown>) {
  const parsed = schema.safeParse(await json.catch(() => null));
  if (!parsed.success)
    throw new AppError("INVALID_REQUEST", {
      message: "Fill in where to post, and pick at least one alert.",
    });
  return parsed.data;
}

// Settings › Notifications: the chats the workspace posts its alerts to. Any member can look; owners
// and admins change them, which shows in Activity. A bot token or webhook never comes back.
export const chatChannelRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWorkspace)
  .get("/", async (c) => c.json({ channels: await listChatChannels(c.var.db, c.var.workspace.id) }))
  .use("*", requireManager)
  .post("/", async (c) => {
    const input = await bodyOf(AddBody, c.req.json());
    const { workspace, db, user } = c.var;
    const channel = await addChatChannel(c.env, db, workspace, user!.id, input);
    await recordChange(c, workspace.id, {
      type: "settings.chat_channel",
      data: { chat: channel.kind, change: "added" },
    });
    return c.json(channel);
  })
  // Which chats a bot could post to, before one is added. The token isn't kept.
  .post("/telegram-chats", async (c) => {
    const { token } = await bodyOf(TokenBody, c.req.json());
    return c.json(await findTelegramChats(token));
  })
  .put("/:id", async (c) => {
    const { alerts } = await bodyOf(AlertsBody, c.req.json());
    const { workspace, db } = c.var;
    const { channel, changed } = await setChatAlerts(db, workspace.id, c.req.param("id"), alerts);
    if (changed)
      await recordChange(c, workspace.id, {
        type: "settings.chat_channel",
        data: { chat: channel.kind, change: "alerts" },
      });
    return c.json(channel);
  })
  .delete("/:id", async (c) => {
    const { workspace, db } = c.var;
    const chat = await removeChatChannel(db, workspace.id, c.req.param("id"));
    await recordChange(c, workspace.id, {
      type: "settings.chat_channel",
      data: { chat, change: "removed" },
    });
    return c.json({ removed: true });
  })
  .post("/:id/pause", async (c) => {
    const { workspace, db } = c.var;
    const { channel, changed } = await pauseChatChannel(db, workspace.id, c.req.param("id"));
    if (changed)
      await recordChange(c, workspace.id, {
        type: "settings.chat_channel",
        data: { chat: channel.kind, change: "paused" },
      });
    return c.json(channel);
  })
  .post("/:id/test", async (c) => {
    const { workspace, db } = c.var;
    const { sent, channel, resumed } = await testChatChannel(
      c.env,
      db,
      workspace,
      c.req.param("id"),
    );
    if (resumed)
      await recordChange(c, workspace.id, {
        type: "settings.chat_channel",
        data: { chat: channel.kind, change: "resumed" },
      });
    return c.json({ sent, channel });
  });
