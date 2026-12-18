import { Hono } from "hono";
import { AppError } from "@relayrunner/errors";
import type { AppEnv } from "../app.ts";
import { createDb } from "../db/index.ts";
import { log } from "../log.ts";
import { handleReaction, verifySlackRequest } from "../operator/slack-feedback.ts";

// Slack's Events API for the RelayRunner Ops app (src/operator/slack-feedback.ts): reactions on
// feedback pings. Public: Slack's signature is the authentication, so this runs before sessions are
// attached and reads the raw body exactly as Slack signed it.
export const slackRoutes = new Hono<AppEnv>().post("/events", async (c) => {
  const secret = c.env.SLACK_SIGNING_SECRET;
  if (!secret) throw new AppError("NOT_FOUND");
  const body = await c.req.text();
  const signed = await verifySlackRequest(
    secret,
    body,
    c.req.header("x-slack-request-timestamp"),
    c.req.header("x-slack-signature"),
  );
  if (!signed) throw new AppError("FORBIDDEN");
  const payload = JSON.parse(body) as {
    type: string;
    challenge?: string;
    event?: { type: string };
  };
  // Slack checks the Request URL once when it's saved in the app's settings.
  if (payload.type === "url_verification") return c.json({ challenge: payload.challenge });
  const event = payload.event;
  if (
    payload.type === "event_callback" &&
    (event?.type === "reaction_added" || event?.type === "reaction_removed")
  ) {
    const outcome = await handleReaction(
      c.env,
      createDb(c.env.DB),
      event as Parameters<typeof handleReaction>[2],
    );
    log.info("feedback.slack_reaction", "feedback reaction from Slack", {
      event: event.type,
      outcome,
    });
  }
  return c.json({ ok: true });
});
