/**
 * The MCP Events extension (SEP-3415, `io.modelcontextprotocol/events`) for this server: clients
 * that support it hear about new feedback without an agent polling list_feedback. One event type,
 * `feedback.received`, by poll (events/poll), push (events/stream) or webhook (events/subscribe).
 * The API keeps webhook subscriptions and delivers to them (apps/api/src/operator/event-webhooks.ts).
 *
 * The cursor is the API's (apps/api/src/operator/feedback-events.ts): opaque here, and the same
 * for both modes, so a client can switch between them.
 */
import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  SUBSCRIPTION_ID_META_KEY,
} from "@modelcontextprotocol/server";
import { AppError } from "@relayrunner/errors";
import { z } from "zod";
import type { OpsApi } from "./api.ts";

const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
const FEEDBACK_EVENT = "feedback.received";

// Errors the extension defines.
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const CALLBACK_ENDPOINT_ERROR = -32027;

// A poll more often than this finds nothing new: feedback arrives a few times a day.
const POLL_MS = 60_000;
// How often an open push stream checks for new feedback. Each check is an API call and a D1 query.
const CHECK_MS = 30_000;
// Heartbeats: the client's suggestion, kept under the idle timeouts of proxies in between.
const HEARTBEAT = { min: 5_000, max: 60_000, default: 30_000 };
// A push stream ends after this, and the client reconnects with its cursor. Operator access
// tokens last 15 minutes, so a reconnect also picks up a refreshed one.
const STREAM_MS = 10 * 60_000;

export const FEEDBACK_SOURCES = ["agent", "dashboard", "machine"] as const;

const FEEDBACK_EVENT_TYPE = {
  name: FEEDBACK_EVENT,
  title: "New feedback",
  description:
    "Someone sent feedback from the dashboard, an agent sent it with send_feedback, or a Mac sent a crash report. Operators' and test accounts' feedback is left out. Read the whole message, the sender and its review status with list_feedback.",
  delivery: ["poll", "push", "webhook"],
  inputSchema: {
    type: "object",
    properties: {
      source: {
        type: "string",
        enum: FEEDBACK_SOURCES,
        description: "Only feedback from this source. Leave out for all of it.",
      },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "The feedback's id, for list_feedback and set_feedback_status.",
      },
      source: { type: "string", enum: FEEDBACK_SOURCES },
      category: { type: "string" },
      summary: { type: "string" },
      tool: { type: ["string", "null"] },
      page: { type: ["string", "null"] },
      agent: { type: ["string", "null"] },
      workspace: {
        type: ["object", "null"],
        properties: { id: { type: "string" }, name: { type: ["string", "null"] } },
      },
    },
    required: ["id", "source", "category", "summary"],
  },
};

const Subscription = z.object({
  name: z.string(),
  arguments: z
    .object({ source: z.enum(FEEDBACK_SOURCES).optional() })
    .strict()
    .optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

interface FeedbackEvent {
  cursor: string;
  id: string;
  at: string;
  [key: string]: unknown;
}

interface FeedbackPage {
  events: FeedbackEvent[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
}

// The cursor goes beside the occurrence on a push stream, and at the response level on a poll.
function occurrence({ cursor: _cursor, at, ...data }: FeedbackEvent) {
  return { eventId: data.id, name: FEEDBACK_EVENT, timestamp: at, data };
}

/** Adds the events/* methods and declares the extension. */
export function registerEvents(server: McpServer, api: OpsApi) {
  const low = server.server;

  async function page(
    params: z.infer<typeof Subscription>,
    cursor: string | null | undefined,
    limit: number,
  ): Promise<FeedbackPage> {
    if (params.name !== FEEDBACK_EVENT) {
      throw new ProtocolError(NOT_FOUND, `No event named ${params.name}.`, { kind: "event" });
    }
    try {
      return await api<FeedbackPage>("/feedback/events", {
        after: cursor ?? undefined,
        max_age_ms: cursor ? params.maxAgeMs : undefined,
        source: params.arguments?.source,
        limit,
      });
    } catch (error) {
      if (error instanceof AppError && error.status === 400)
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
      throw error;
    }
  }

  low.setRequestHandler(
    "events/list",
    { params: z.object({ cursor: z.string().optional() }).passthrough().optional() },
    () => ({ events: [FEEDBACK_EVENT_TYPE] }),
  );

  low.setRequestHandler(
    "events/poll",
    { params: Subscription.extend({ maxEvents: z.number().int().min(1).optional() }) },
    async (params) => {
      const result = await page(params, params.cursor, Math.min(params.maxEvents ?? 50, 100));
      return {
        events: result.events.map(occurrence),
        cursor: result.cursor,
        truncated: result.truncated,
        hasMore: result.hasMore,
        nextPollMs: POLL_MS,
      };
    },
  );

  low.setRequestHandler(
    "events/stream",
    { params: Subscription.extend({ heartbeatMs: z.number().int().min(1).optional() }) },
    async (params, ctx) => {
      const meta = { [SUBSCRIPTION_ID_META_KEY]: ctx.mcpReq.id };
      const heartbeatMs = Math.min(
        Math.max(params.heartbeatMs ?? HEARTBEAT.default, HEARTBEAT.min),
        HEARTBEAT.max,
      );
      const { signal } = ctx.mcpReq;
      const notify = (method: string, body: Record<string, unknown>) =>
        ctx.mcpReq.notify({ method, params: { ...body, _meta: meta } } as never);
      // An invalid subscription errors here, before the stream opens.
      let pending: FeedbackPage | undefined = await page(params, params.cursor, 100);
      await notify("notifications/events/active", {
        cursor: pending.cursor,
        truncated: pending.truncated,
        heartbeatMs,
      });
      const ends = Date.now() + STREAM_MS;
      let cursor = pending.cursor;
      let lastSent = Date.now();
      let checkAt = Date.now();
      while (!signal.aborted && Date.now() < ends) {
        if (Date.now() >= checkAt) {
          checkAt = Date.now() + CHECK_MS;
          try {
            let more = true;
            while (more) {
              // The first page was read above, to open the stream.
              const result = pending ?? (await page(params, cursor, 100));
              pending = undefined;
              for (const event of result.events) {
                await notify("notifications/events/event", {
                  ...occurrence(event),
                  cursor: event.cursor,
                });
                lastSent = Date.now();
              }
              cursor = result.cursor;
              more = result.hasMore;
            }
          } catch (error) {
            // The operator's token expired or lost the role: end the stream, so the client
            // reconnects with a fresh token (or learns it can't).
            if (error instanceof AppError && (error.status === 401 || error.status === 403)) break;
            await notify("notifications/events/error", {
              error: {
                code: ProtocolErrorCode.InternalError,
                message: "Couldn't read new feedback.",
              },
            });
            lastSent = Date.now();
          }
        }
        if (Date.now() - lastSent >= heartbeatMs) {
          await notify("notifications/events/heartbeat", { cursor });
          lastSent = Date.now();
        }
        await sleep(Math.min(checkAt, lastSent + heartbeatMs) - Date.now(), signal);
      }
      return { _meta: meta };
    },
  );

  const Webhook = Subscription.pick({ name: true, arguments: true, _meta: true });

  // The API's answer, or its error as the extension's error codes.
  async function webhookCall<T>(path: string, body: unknown) {
    try {
      return await api<T>(path, {}, body);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (error.code === "EVENT_WEBHOOK_UNREACHABLE")
        throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, error.message, error.details);
      if (error.code === "EVENT_SUBSCRIPTION_LIMIT")
        throw new ProtocolError(RESOURCE_EXHAUSTED, error.message);
      if (error.status === 400)
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
      throw error;
    }
  }

  low.setRequestHandler(
    "events/subscribe",
    {
      params: Webhook.extend({
        delivery: z.object({ mode: z.literal("webhook"), url: z.string(), secret: z.string() }),
        cursor: z.string().nullable().optional(),
        maxAgeMs: z.number().int().min(0).optional(),
        ttlMs: z.number().int().min(0).nullable().optional(),
      }),
    },
    async (params) => {
      if (params.name !== FEEDBACK_EVENT)
        throw new ProtocolError(NOT_FOUND, `No event named ${params.name}.`, { kind: "event" });
      return webhookCall<Record<string, unknown>>("/events/subscribe", {
        name: params.name,
        arguments: params.arguments ?? {},
        url: params.delivery.url,
        secret: params.delivery.secret,
        cursor: params.cursor ?? null,
        maxAgeMs: params.maxAgeMs,
        ttlMs: params.ttlMs,
      });
    },
  );

  low.setRequestHandler(
    "events/unsubscribe",
    { params: Webhook.extend({ delivery: z.object({ url: z.string() }).passthrough() }) },
    async (params) => {
      if (params.name !== FEEDBACK_EVENT)
        throw new ProtocolError(NOT_FOUND, `No event named ${params.name}.`, { kind: "event" });
      await webhookCall("/events/unsubscribe", {
        name: params.name,
        arguments: params.arguments ?? {},
        url: params.delivery.url,
      });
      return {};
    },
  );

  low.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });
}

/** Waits `ms`, or less when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(ms, 0));
    signal.addEventListener("abort", done, { once: true });
  });
}
