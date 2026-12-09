import { DurableObject } from "cloudflare:workers";
import {
  type EnvironmentsRequest,
  type EnvironmentsResponse,
  type ImagesRequest,
  type ImagesResponse,
  type LauncherRequest,
  type LauncherResponse,
  MODAL_PORT,
  type StartRequest,
  type StartResponse,
  type StatusRequest,
  type StatusResponse,
  type StopRequest,
  type StopResponse,
  type VerifyRequest,
  type VerifyResponse,
} from "@relayrunner/modal-launcher/protocol";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";
import { withTimeout } from "./blacksmith-syncer.ts";

// Modal's SDK and gRPC need more memory than `lite` has.
const INSTANCE = "basic";
const BOOT_TIMEOUT_MS = 60_000;
const HEALTH_TIMEOUT_MS = 5_000;
// Starting a sandbox pulls the runner image into Modal the first time, which can take minutes.
const RUN_TIMEOUT_MS = 5 * 60_000;
// The container stays up between a workspace's requests (every running job's status check comes
// through it), and stops once nothing has asked for this long.
const IDLE_MS = 10 * 60_000;
const CALL_TIMEOUT_MS = BOOT_TIMEOUT_MS + RUN_TIMEOUT_MS + 30_000;

// One per workspace, addressed by workspace id. Starts the Modal launcher container
// (packages/modal-launcher) and passes it requests, each with the workspace's Modal token.
export class ModalLauncher extends DurableObject<Env> {
  async run(request: LauncherRequest): Promise<LauncherResponse> {
    const startedAt = Date.now();
    const container = this.ctx.container;
    if (!container) return { ok: false, reason: "error", message: "no container is configured" };
    try {
      if (!container.running) {
        container.start({
          image: container.images.modal,
          instance: INSTANCE,
          enableInternet: true,
        });
        await container.setInactivityTimeout(IDLE_MS);
      }
      const port = container.getTcpPort(MODAL_PORT);
      await waitForHealth(port);
      const body = await withTimeout(RUN_TIMEOUT_MS, "the Modal launcher", async (signal) => {
        const response = await port.fetch("http://modal/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
          signal,
        });
        return (await response.json()) as LauncherResponse;
      });
      logRun(request, startedAt, body.ok ? {} : { reason: body.reason, error: body.message });
      return body;
    } catch (error) {
      const message = errorMessage(error);
      logRun(request, startedAt, { reason: "error", error: message });
      return { ok: false, reason: "error", message: `the Modal launcher failed: ${message}` };
    }
  }
}

async function waitForHealth(port: Fetcher) {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    try {
      const ok = await withTimeout(HEALTH_TIMEOUT_MS, "the health check", async (signal) => {
        const response = await port.fetch("http://modal/health", { signal });
        await response.body?.cancel();
        return response.ok;
      });
      if (ok) return;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) throw new Error("the container didn't start");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function logRun(request: LauncherRequest, startedAt: number, fields: Record<string, unknown>) {
  (fields.reason ? log.warn : log.info)("provider.modal_launcher_run", "modal launcher run", {
    kind: request.kind,
    ...(request.kind === "start"
      ? { workspaceId: request.workspaceId, jobId: request.jobId }
      : request.kind === "status" || request.kind === "stop"
        ? { sandboxId: request.sandboxId }
        : {}),
    durationMs: Date.now() - startedAt,
    ...fields,
  });
}

/** Talks to a workspace's Modal launcher; undefined where the binding isn't set up (tests). */
export interface ModalCalls {
  run(request: VerifyRequest): Promise<VerifyResponse>;
  run(request: EnvironmentsRequest): Promise<EnvironmentsResponse>;
  run(request: ImagesRequest): Promise<ImagesResponse>;
  run(request: StartRequest): Promise<StartResponse>;
  run(request: StatusRequest): Promise<StatusResponse>;
  run(request: StopRequest): Promise<StopResponse>;
}

export function modalLauncher(env: Env, workspaceId: string): ModalCalls | undefined {
  const namespace = env.MODAL_LAUNCHER;
  if (!namespace) return undefined;
  const run = (request: LauncherRequest): Promise<LauncherResponse> =>
    withTimeout(
      CALL_TIMEOUT_MS,
      "the Modal launcher",
      async () => (await namespace.getByName(workspaceId).run(request)) as LauncherResponse,
    );
  return { run } as ModalCalls;
}
