import { beforeAll, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { notifyOperators, opsSlack } from "./notify.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

describe("operator notices", () => {
  test("opsSlack is null without a webhook", () => {
    expect(opsSlack({ OPERATOR_SLACK_WEBHOOK_URL: undefined }, "price-check")).toBeNull();
    expect(opsSlack({ OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.example/x" }, "digest")).toBe(
      "https://hooks.example/x",
    );
  });

  test("feedback goes to its own webhook when set, else the ops Slack", () => {
    const ops = "https://hooks.example/ops";
    const feedback = "https://hooks.example/feedback";
    expect(opsSlack({ OPERATOR_SLACK_WEBHOOK_URL: ops }, "feedback")).toBe(ops);
    expect(
      opsSlack(
        {
          OPERATOR_SLACK_WEBHOOK_URL: ops,
          FEEDBACK_SLACK_WEBHOOK_URL: feedback,
        },
        "feedback",
      ),
    ).toBe(feedback);
    expect(opsSlack({ FEEDBACK_SLACK_WEBHOOK_URL: feedback }, "feedback")).toBe(feedback);
    expect(
      opsSlack(
        {
          OPERATOR_SLACK_WEBHOOK_URL: ops,
          FEEDBACK_SLACK_WEBHOOK_URL: feedback,
        },
        "milestone",
      ),
    ).toBe(ops);
  });

  test("notifyOperators posts and emails, and a failed post doesn't stop the email", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn(async () => ({ messageId: "m" }));
    const post = vi.fn(async () => new Response(null, { status: 500 }));
    await notifyOperators(
      {
        ...env,
        OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.example/x",
        OPERATOR_ALERT_EMAIL: "ops@example.com",
        EMAIL: { send } as unknown as SendEmail,
      },
      {
        kind: "dead-letter-alert",
        slack: "3 dead letters",
        emails: [{ template: "dead-letter-alert", context: { count: 3, threshold: 2 } }],
      },
      post,
    );
    expect(post).toHaveBeenCalledWith("https://hooks.example/x", expect.anything());
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.parse(error.mock.calls[0]![0])).toMatchObject({
      msg: "operator notice not posted",
    });
    error.mockRestore();
  });
});
