// What the API's ModalLauncher Durable Object and the Modal launcher container (src/server.ts) say
// to each other. The Durable Object POSTs one request to /run and the container answers. Every
// request carries the workspace's Modal token, because the container keeps nothing between requests.

export const MODAL_PORT = 8080;

// The Modal app, in the workspace's own Modal account, that every runner sandbox belongs to.
export const MODAL_APP = "relayrunner";

// Where volume mode mounts the repo's cache. Not /cache, where the ci-docker image's own hooks look.
export const CACHE_VOLUME_PATH = "/relayrunner-cache";

/** A Modal token, as `modal token new` makes it. */
export interface ModalCredentials {
  tokenId: string;
  tokenSecret: string;
  // A Modal environment other than the account's default.
  environment?: string;
}

/**
 * Where an image setting points: an Image in the workspace's Modal account (a name, `name:tag` or
 * `im-…` id) or a registry tag. Left out, it's read from the text (a `/` or `:` means registry).
 */
export type ImageSource = "modal" | "registry";

/**
 * Check a token works: find or create the relayrunner app. With an image setting that names a Modal
 * Image (by name or id), also check the account has it. A registry tag is only checked at the first
 * job's build.
 */
export interface VerifyRequest {
  kind: "verify";
  credentials: ModalCredentials;
  image?: string | null;
  imageSource?: ImageSource | null;
}

/** The token's Modal environments, to pick one from. */
export interface EnvironmentsRequest {
  kind: "environments";
  credentials: ModalCredentials;
}

/** The Images published under a name in the credentials' environment, newest first. */
export interface ImagesRequest {
  kind: "images";
  credentials: ModalCredentials;
}

/** Start one sandbox that runs GitHub's runner with a one-job JIT config. */
export interface StartRequest {
  kind: "start";
  credentials: ModalCredentials;
  workspaceId: string;
  jobId: number;
  jitConfig: string;
  // A registry tag, an Image published under a name in the workspace's Modal account, or `runner`:
  // the workspace's image setting (a Modal Image name or id, a registry tag, or null for GitHub's
  // runner image) with the runner setup layered on top (src/runner-image.ts).
  image: string | { name: string } | { runner: string | null; source?: ImageSource | null };
  // Modal's VM runtime instead of gVisor.
  runtime?: "vm";
  // Modal's alpha Docker support on gVisor.
  docker?: boolean;
  // Mount path -> Volume name, created when missing.
  volumes?: Record<string, string>;
  // This job may save the repo's cache (a trusted ref). Sets RELAYRUNNER_CACHE_SAVE=1 for the
  // image's hooks, and in snapshot mode lets the launcher take the snapshot.
  cacheSave?: boolean;
  // Snapshot mode: mount the Image published under this name at /var/lib/docker before the job,
  // and with cacheSave, snapshot that directory after it and publish it under the same name.
  snapshotCache?: { name: string };
  // Volume mode: mount the repo's cache Volume (Volume v2, created when missing) at CACHE_VOLUME_PATH,
  // read-only unless the job may save. The cache action unpacks and packs tarballs on it inside the
  // sandbox; after the runner exits the launcher's command syncs it, so writes land before the
  // sandbox stops. Nothing runs outside the sandbox during the job.
  cacheVolume?: { name: string; readOnly: boolean };
  // Run the cache agent for the job (see server.ts): mounts and snapshots that the cache action asks
  // for, under Image names that start with prefix (one per repo).
  cacheAgent?: { prefix: string };
  cpu: number;
  memoryMiB: number;
  timeoutMs: number;
  // The most sandboxes the workspace may have running at once; past it the answer is `full`.
  maxSandboxes: number;
}

/** Whether a sandbox is still running. */
export interface StatusRequest {
  kind: "status";
  credentials: ModalCredentials;
  sandboxId: string;
}

/** Stop a sandbox. Stopping one that already ended succeeds. */
export interface StopRequest {
  kind: "stop";
  credentials: ModalCredentials;
  sandboxId: string;
}

export type LauncherRequest =
  | VerifyRequest
  | EnvironmentsRequest
  | ImagesRequest
  | StartRequest
  | StatusRequest
  | StopRequest;

export type LauncherFailure = {
  ok: false;
  // auth: Modal refused the token. full: the workspace's pool is at its limit. error: anything else.
  reason: "auth" | "full" | "error";
  message: string;
};

// image: the image setting names a Modal Image the account doesn't have.
export type VerifyResponse =
  | { ok: true; appId: string }
  | LauncherFailure
  | { ok: false; reason: "image"; message: string };
export type EnvironmentsResponse =
  | { ok: true; environments: { name: string; default: boolean }[] }
  | LauncherFailure;
// name is the full `name:tag`; updatedAt is seconds since the epoch.
export type ImagesResponse =
  | { ok: true; images: { name: string; updatedAt: number }[] }
  | LauncherFailure;
export type StartResponse = { ok: true; sandboxId: string; running: number } | LauncherFailure;
// exitCode is null while the sandbox runs.
export type StatusResponse = { ok: true; exitCode: number | null } | LauncherFailure;
export type StopResponse = { ok: true } | LauncherFailure;

export type LauncherResponse =
  | VerifyResponse
  | EnvironmentsResponse
  | ImagesResponse
  | StartResponse
  | StatusResponse
  | StopResponse;
