import { type InputRequiredResult, isInputRequiredResult } from "@modelcontextprotocol/server";
import { AppError, describeError } from "@relayrunner/errors";
import { RUNNER_KEYS } from "@relayrunner/runner-order";
import { z } from "zod";
import type { Workspace, WorkspaceApi } from "./api.ts";

// What every tool needs, built once per request in index.ts: the API as the agent, the
// connection's workspaces, and how a call's `workspace` argument resolves to one of them.

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

// API errors, and calls the model can fix itself (such as naming a workspace), come back as tool
// errors the model can read and act on, not protocol errors: the message, then the code. Answers
// are unindented JSON: every byte counts against the client's tool-result cap. A request for the
// person (connect_provider's link) goes out as it is.
export async function answer(read: () => Promise<unknown>): Promise<Result | InputRequiredResult> {
  try {
    const value = await read();
    if (isInputRequiredResult(value)) return value;
    return { content: [{ type: "text", text: JSON.stringify(value) }] };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { content: [{ type: "text", text: describeError(error) }], isError: true };
  }
}

export const workspaceArg = z
  .string()
  .optional()
  .describe(
    "Which workspace, by id or name (see list_workspaces). Needed only when this connection reads more than one.",
  );

/** A runner cloud: every provider but self-hosted, GitHub-hosted and Balance, which have nothing to connect. */
export const cloudArg = z.enum(RUNNER_KEYS).exclude(["machine", "github", "balance"]);

export const repositoryArg = z
  .string()
  .optional()
  .describe("A repository in the workspace, as owner/name, for the runner order its jobs walk.");

export const routerNameArg = z
  .string()
  .optional()
  .describe(
    "A router config's name, such as 'lite': lowercase letters, digits and hyphens. Not with repository.",
  );

/** The item `query` names, by id or name (any case). NOT_FOUND names `listTool` to look in. */
export function findNamed<T extends { id: string; name: string }>(
  items: T[],
  query: string,
  { noun, listTool }: { noun: string; listTool: string },
): T {
  const named = items.filter(
    ({ id, name }) => id === query || name.toLowerCase() === query.toLowerCase(),
  );
  if (named.length === 1) return named[0];
  throw new AppError("NOT_FOUND", {
    message:
      named.length === 0
        ? `No ${noun} "${query}". See ${listTool}.`
        : `More than one ${noun} is named "${query}". Pass its id from ${listTool}.`,
  });
}

export interface ToolContext {
  request: WorkspaceApi;
  /** The connection's workspaces, asked of the API again so a change just made shows. */
  listWorkspaces: () => Promise<Workspace[]>;
  /** The workspace a call names (by id or name), or the connection's only one. */
  workspaceId: (workspace: string | undefined) => string;
  /** A /workspaces/:id path, for the workspace a call names. */
  workspacePath: (workspace: string | undefined, path: string) => string;
}

/**
 * `known` is the connection's workspaces as index.ts last heard them, up to a minute ago (loadMe in
 * api.ts); `reload` asks the API again.
 */
export function toolContext(
  request: WorkspaceApi,
  known: Workspace[],
  reload: () => Promise<Workspace[]> = async () => known,
): ToolContext {
  let workspaces = known;
  const named = (workspace: string | undefined) => {
    if (workspace) {
      return findNamed(workspaces, workspace, { noun: "workspace", listTool: "list_workspaces" });
    }
    if (workspaces.length === 1) return workspaces[0];
    throw new AppError("WORKSPACE_REQUIRED", {
      message: `This connection reads ${workspaces.length} workspaces. Pass workspace (an id or name from list_workspaces).`,
    });
  };
  const workspaceId = (workspace: string | undefined) => named(workspace).id;
  return {
    request,
    listWorkspaces: async () => (workspaces = await reload()),
    workspaceId,
    workspacePath: (workspace, path) =>
      `/workspaces/${encodeURIComponent(workspaceId(workspace))}/${path}`,
  };
}
