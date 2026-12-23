import { describe, expect, test } from "vitest";
import { toOutsideActivityMessage } from "./outside-activity.ts";

const octo = { id: 5, login: "octo", type: "User" };
const written = (over: object = {}) => ({
  html_url: "https://github.com/acme/app/x",
  body: "hello",
  author_association: "NONE",
  user: octo,
  ...over,
});
const thread = (over: object = {}) => ({ ...written(), number: 12, title: "Add a thing", ...over });
const read = (event: string, payload: object) =>
  toOutsideActivityMessage(event, "d", {
    repository: { id: 1, full_name: "acme/app" },
    sender: octo,
    ...payload,
  });
const activity = (event: string, payload: object) => {
  const message = read(event, payload);
  return message?.event === "outside_activity" ? message.activity : null;
};

describe("toOutsideActivityMessage", () => {
  test("reads issues, pull requests, comments and reviews", () => {
    expect(read("issues", { action: "opened", issue: thread() })).toMatchObject({
      app: "org",
      event: "outside_activity",
      repository: { fullName: "acme/app" },
      activity: { did: "opened", on: "issue", number: 12, author: { id: 5, login: "octo" } },
    });
    expect(activity("pull_request", { action: "opened", pull_request: thread() })).toMatchObject({
      did: "opened",
      on: "pull_request",
      reviewState: null,
    });
    const comment = written({ html_url: "https://github.com/acme/app/c" });
    expect(
      activity("issue_comment", { action: "created", issue: thread(), comment }),
    ).toMatchObject({ did: "commented", on: "issue", url: "https://github.com/acme/app/c" });
    expect(
      activity("issue_comment", {
        action: "created",
        issue: thread({ pull_request: { url: "x" } }),
        comment,
      }),
    ).toMatchObject({ did: "commented", on: "pull_request" });
    expect(
      activity("pull_request_review", {
        action: "submitted",
        pull_request: thread(),
        review: written({ state: "approved", body: null }),
      }),
    ).toMatchObject({ did: "reviewed", on: "pull_request", reviewState: "approved", body: "" });
  });

  test("an outsider's comment on a team member's issue counts, and not the reverse", () => {
    const ours = { author_association: "MEMBER", user: { id: 1, login: "us", type: "User" } };
    expect(
      activity("issue_comment", { action: "created", issue: thread(ours), comment: written() }),
    ).not.toBeNull();
    expect(
      read("issue_comment", {
        action: "created",
        sender: ours.user,
        issue: thread(),
        comment: written(ours),
      }),
    ).toBeNull();
  });

  test("drops the team, bots, other actions and incomplete payloads", () => {
    for (const author_association of ["OWNER", "MEMBER", "COLLABORATOR"])
      expect(
        read("issues", { action: "opened", issue: thread({ author_association }) }),
      ).toBeNull();
    const bot = { id: 9, login: "changeset-bot[bot]", type: "Bot" };
    expect(
      read("issues", { action: "opened", sender: bot, issue: thread({ user: bot }) }),
    ).toBeNull();
    // Someone on the team reopening an outsider's issue.
    expect(
      read("issues", { action: "reopened", sender: { id: 1, login: "us" }, issue: thread() }),
    ).toBeNull();
    expect(read("issues", { action: "labeled", issue: thread() })).toBeNull();
    expect(read("star", { action: "created" })).toBeNull();
    expect(read("issues", { action: "opened" })).toBeNull();
    expect(toOutsideActivityMessage("issues", "d", null)).toBeNull();
  });
});
