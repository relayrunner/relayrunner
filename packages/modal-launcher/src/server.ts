// The Modal launcher container's server (Dockerfile). The API's ModalLauncher Durable Object starts
// the container and POSTs requests to /run. Each request carries the workspace's Modal token and
// makes a fresh Modal client with it, so no credentials outlive the request.
//
// Modal's JS SDK speaks gRPC over node:http2, which Workers don't have; that's why this runs in a
// container. Node runs this file as TypeScript directly (type stripping), so it uses no TS-only
// syntax.

import { createServer, type IncomingMessage } from "node:http";
import { ModalClient } from "modal";
import {
  type LauncherRequest,
  type LauncherResponse,
  MODAL_APP,
  MODAL_PORT,
  type ModalCredentials,
  type StartRequest,
} from "./protocol.ts";

// Requests carry a JIT config of a few KB; anything much bigger isn't one.
const MAX_BODY_BYTES = 65_536;
// Tags on every sandbox, so the pool count and a sweep find ours.
const WORKSPACE_TAG = "relayrunner_workspace";
const JOB_TAG = "relayrunner_job";
// Where GitHub's runner image keeps the runner.
// An image may bring its own start script (to start Docker or set runner hooks first); it ends by
// exec'ing the runner the same way.
const RUNNER_COMMAND =
  'if [ -x /opt/relayrunner/start.sh ]; then exec /opt/relayrunner/start.sh; fi; exec /home/runner/run.sh --jitconfig "$RUNNER_JIT_CONFIG"';

class LauncherError extends Error {
  reason: "auth" | "full" | "error";
  constructor(reason: "auth" | "full" | "error", message: string) {
    super(message);
    this.reason = reason;
  }
}

function client(credentials: ModalCredentials) {
  return new ModalClient({
    tokenId: credentials.tokenId,
    tokenSecret: credentials.tokenSecret,
    ...(credentials.environment ? { environment: credentials.environment } : {}),
  });
}

async function app(modal: ModalClient, credentials: ModalCredentials) {
  return modal.apps.fromName(MODAL_APP, {
    createIfMissing: true,
    ...(credentials.environment ? { environment: credentials.environment } : {}),
  });
}

// The workspace's sandboxes that are still running.
async function running(modal: ModalClient, workspaceId: string) {
  let count = 0;
  for await (const sandbox of modal.sandboxes.list({ tags: { [WORKSPACE_TAG]: workspaceId } })) {
    if ((await sandbox.poll()) === null) count++;
  }
  return count;
}

async function start(request: StartRequest) {
  const modal = client(request.credentials);
  try {
    const live = await running(modal, request.workspaceId);
    if (live >= request.maxSandboxes)
      throw new LauncherError("full", `${live} of ${request.maxSandboxes} sandboxes are running`);
    const [modalApp, secret] = await Promise.all([
      app(modal, request.credentials),
      modal.secrets.fromObject({ RUNNER_JIT_CONFIG: request.jitConfig }),
    ]);
    const environment = request.credentials.environment
      ? { environment: request.credentials.environment }
      : {};
    const image =
      typeof request.image === "string"
        ? modal.images.fromRegistry(request.image)
        : await modal.images.fromName(request.image.name, environment);
    const volumes = Object.fromEntries(
      await Promise.all(
        Object.entries(request.volumes ?? {}).map(
          async ([path, name]) =>
            [
              path,
              await modal.volumes.fromName(name, { createIfMissing: true, ...environment }),
            ] as const,
        ),
      ),
    );
    const sandbox = await modal.sandboxes.create(modalApp, image, {
      command: ["/bin/bash", "-c", RUNNER_COMMAND],
      workdir: "/home/runner",
      cpu: request.cpu,
      memoryMiB: request.memoryMiB,
      timeoutMs: request.timeoutMs,
      secrets: [secret],
      ...(request.runtime ? { runtime: request.runtime } : {}),
      ...(request.docker ? { experimentalOptions: { enable_docker: true } } : {}),
      ...(Object.keys(volumes).length ? { volumes } : {}),
      // Modal runs a sandbox's command as root; GitHub's runner refuses that unless told.
      env: {
        RUNNER_ALLOW_RUNASROOT: "1",
        ...(request.cacheSave ? { RELAYRUNNER_CACHE_SAVE: "1" } : {}),
      },
      tags: { [WORKSPACE_TAG]: request.workspaceId, [JOB_TAG]: String(request.jobId) },
    });
    return { ok: true as const, sandboxId: sandbox.sandboxId, running: live + 1 };
  } finally {
    modal.close();
  }
}

async function handle(request: LauncherRequest): Promise<LauncherResponse> {
  if (request.kind === "verify") {
    const modal = client(request.credentials);
    try {
      const modalApp = await app(modal, request.credentials);
      return { ok: true, appId: modalApp.appId };
    } finally {
      modal.close();
    }
  }
  if (request.kind === "start") return start(request);
  const modal = client(request.credentials);
  try {
    const sandbox = await modal.sandboxes.fromId(request.sandboxId);
    if (request.kind === "status") return { ok: true, exitCode: await sandbox.poll() };
    await sandbox.terminate();
    return { ok: true };
  } finally {
    modal.close();
  }
}

// Modal's errors carry gRPC status names; these mean the token was refused.
const AUTH_FAILURE =
  /unauthenticated|permission.?denied|invalid.*token|token.*(invalid|not found)/i;

function failure(error: unknown): LauncherResponse {
  if (error instanceof LauncherError)
    return { ok: false, reason: error.reason, message: error.message };
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, reason: AUTH_FAILURE.test(message) ? "auth" : "error", message };
}

function readBody(request: IncomingMessage) {
  return new Promise<string>((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        reject(new Error("request too large"));
        request.destroy();
      }
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/health") {
    response.writeHead(200).end("ok");
    return;
  }
  if (request.method !== "POST" || request.url !== "/run") {
    response.writeHead(404).end();
    return;
  }
  let answer: LauncherResponse;
  try {
    answer = await handle(JSON.parse(await readBody(request)) as LauncherRequest);
  } catch (error) {
    answer = failure(error);
  }
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
}).listen(MODAL_PORT);
