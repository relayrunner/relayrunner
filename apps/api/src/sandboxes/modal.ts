// The Modal adapter. Modal's SDK needs HTTP/2, which Workers can't speak, so every call goes
// through the workspace's ModalLauncher (src/durable-objects/modal-launcher.ts), a Node container
// that runs the SDK. Modal-specific choices live here: the VM runtime whenever the job needs Docker
// (gVisor can't run it), the runner image, and a per-repo Volume as the cache. Directory snapshots
// (the cache agent) stay reachable through experiment labels on a bare `relayrunner-modal` job.
import type { ModalCredentials } from "@relayrunner/modal-launcher/protocol";
import { modalLauncher } from "../durable-objects/modal-launcher.ts";
import { hasModalConnection, modalAccount } from "../providers/connections/modal-connection.ts";
import { cacheVolumeV2Name, modalOptions, MODAL_RUNNER_IMAGE } from "../routing/modal-runner.ts";
import type { SandboxAdapter, SandboxSpec } from "./adapter.ts";

interface ModalAccount {
  credentials: ModalCredentials;
  maxSandboxes: number;
}

// The image a routed job starts from: GitHub's runner with Docker and the cache hooks, published
// into the workspace's Modal account by scripts/publish-image.ts (packages/modal-launcher).
// Prototype: a connection option, or one image prepared on connect, later.
const ROUTED_IMAGE = { name: "relayrunner-ci-docker" };

/** The launcher's start fields for a spec. */
export function modalStart(spec: SandboxSpec) {
  // A workflow that names `relayrunner-modal` itself picks options with labels.
  if (spec.labels.some((label) => label.toLowerCase() === "relayrunner-modal"))
    return modalOptions(spec.labels, spec.repo);
  return {
    image: spec.docker || spec.cache ? ROUTED_IMAGE : MODAL_RUNNER_IMAGE,
    ...(spec.docker && { runtime: "vm" as const }),
    ...(spec.cache && {
      cacheVolume: { name: cacheVolumeV2Name(spec.cache.namespace), readOnly: !spec.cache.save },
    }),
  };
}

export const modalAdapter: SandboxAdapter<ModalAccount> = {
  id: "modal",
  connected: (db, workspaceId) => hasModalConnection(db, workspaceId),
  account: (env, db, workspaceId) => modalAccount(env, db, workspaceId),
  async start(env, account, spec) {
    const launcher = modalLauncher(env, spec.workspaceId);
    if (!launcher)
      return { ok: false, reason: "error", message: "the Modal launcher isn't set up" };
    return launcher.run({
      kind: "start",
      credentials: account.credentials,
      workspaceId: spec.workspaceId,
      jobId: spec.jobId,
      jitConfig: spec.jitConfig,
      ...modalStart(spec),
      cpu: spec.cpus,
      memoryMiB: spec.memoryMiB,
      timeoutMs: spec.timeoutMs,
      maxSandboxes: account.maxSandboxes,
    });
  },
  async status(env, account, { workspaceId, sandboxId }) {
    const launcher = modalLauncher(env, workspaceId);
    if (!launcher)
      return { ok: false, reason: "error", message: "the Modal launcher isn't set up" };
    return launcher.run({ kind: "status", credentials: account.credentials, sandboxId });
  },
  async stop(env, account, { workspaceId, sandboxId }) {
    await modalLauncher(env, workspaceId)?.run({
      kind: "stop",
      credentials: account.credentials,
      sandboxId,
    });
  },
};
