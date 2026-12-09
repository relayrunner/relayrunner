// The Modal launcher container's server (Dockerfile). The API's ModalLauncher Durable Object starts
// the container and POSTs requests to /run. Each request carries the workspace's Modal token and
// makes a fresh Modal client with it, so no credentials outlive the request.
//
// Modal's JS SDK speaks gRPC over node:http2, which Workers don't have; that's why this runs in a
// container. Node runs this file as TypeScript directly (type stripping), so it uses no TS-only
// syntax.

import { createServer, type IncomingMessage } from "node:http";
import { type App, type Image, ModalClient, NotFoundError, type Secret, type Volume } from "modal";
import { baseImage, runnerImage, sourceOf } from "./runner-image.ts";
import {
  type LauncherRequest,
  type LauncherResponse,
  CACHE_BRANCHES_PATH,
  CACHE_VOLUME_PATH,
  MODAL_APP,
  MODAL_PORT,
  type ModalCredentials,
  type ImagesRequest,
  type ImagesResponse,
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
// Volume mode keeps the shell around the runner, so once the job is over it can flush the cache
// Volume's writes before the sandbox ends.
const RUNNER_THEN_SYNC = `if [ -x /opt/relayrunner/start.sh ]; then /opt/relayrunner/start.sh; else /home/runner/run.sh --jitconfig "$RUNNER_JIT_CONFIG"; fi; code=$?; sync ${CACHE_VOLUME_PATH} 2>/dev/null || sync; [ -d ${CACHE_BRANCHES_PATH} ] && sync ${CACHE_BRANCHES_PATH} 2>/dev/null; exit $code`;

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

// Starts take turns from the pool count to the create, so two jobs that arrive together can't both
// see the last free slot. One launcher serves one workspace, so this covers its whole pool.
let turn: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const result = turn.then(work, work);
  turn = result.catch(() => undefined);
  return result;
}

async function start(request: StartRequest) {
  const modal = client(request.credentials);
  try {
    const [modalApp, secret] = await Promise.all([
      app(modal, request.credentials),
      modal.secrets.fromObject({ RUNNER_JIT_CONFIG: request.jitConfig }),
    ]);
    const environment = request.credentials.environment
      ? { environment: request.credentials.environment }
      : {};
    // Built before taking a turn: the first build on a new base can take a minute or two.
    const image = await runnerImage(
      modal,
      modalApp,
      request.image.runner,
      environment,
      request.image.source,
    );
    return await oneAtATime(async () => {
      const live = await running(modal, request.workspaceId);
      if (live >= request.maxSandboxes)
        throw new LauncherError("full", `${live} of ${request.maxSandboxes} sandboxes are running`);
      return await create(modal, request, modalApp, secret, image, environment, live);
    });
  } finally {
    modal.close();
  }
}

async function create(
  modal: ModalClient,
  request: StartRequest,
  modalApp: App,
  secret: Secret,
  image: Image,
  environment: { environment?: string },
  live: number,
) {
  const volumes: Record<string, Volume> = {};
  if (request.cacheVolume) {
    const { name, readOnly, branches } = request.cacheVolume;
    const open = (volume: string) =>
      modal.volumes.fromName(volume, { createIfMissing: true, version: 2, ...environment });
    volumes[CACHE_VOLUME_PATH] = (await open(name)).withMountOptions({ readOnly });
    if (branches) volumes[CACHE_BRANCHES_PATH] = await open(branches.name);
  }
  const sandbox = await modal.sandboxes.create(modalApp, image, {
    command: ["/bin/bash", "-c", request.cacheVolume ? RUNNER_THEN_SYNC : RUNNER_COMMAND],
    workdir: "/home/runner",
    cpu: request.cpu,
    memoryMiB: request.memoryMiB,
    timeoutMs: request.timeoutMs,
    secrets: [secret],
    ...(request.runtime ? { runtime: request.runtime } : {}),
    ...(Object.keys(volumes).length ? { volumes } : {}),
    // Modal runs a sandbox's command as root; GitHub's runner refuses that unless told.
    env: {
      RUNNER_ALLOW_RUNASROOT: "1",
      ...(request.cacheVolume
        ? {
            RELAYRUNNER_CACHE_MODE: "volume",
            RELAYRUNNER_CACHE_DIR: CACHE_VOLUME_PATH,
            ...(request.cacheVolume.readOnly ? {} : { RELAYRUNNER_CACHE_SAVE: "1" }),
            ...(request.cacheVolume.branches
              ? {
                  RELAYRUNNER_CACHE_BRANCHES_DIR: CACHE_BRANCHES_PATH,
                  RELAYRUNNER_CACHE_BRANCH: request.cacheVolume.branches.branch,
                }
              : {}),
          }
        : {}),
    },
    tags: { [WORKSPACE_TAG]: request.workspaceId, [JOB_TAG]: String(request.jobId) },
  });
  return { ok: true as const, sandboxId: sandbox.sandboxId, running: live + 1 };
}

// Enough to pick from; an account with more can still type the name.
const MAX_IMAGES = 500;

async function listImages(request: ImagesRequest): Promise<ImagesResponse> {
  const modal = client(request.credentials);
  try {
    const images: { name: string; updatedAt: number }[] = [];
    let pageToken = "";
    do {
      const page = await modal.cpClient.imageListTags({
        environmentName: request.credentials.environment ?? "",
        tagPrefix: "",
        maxObjects: 100,
        pageToken,
        imageId: "",
      });
      for (const item of page.items) images.push({ name: item.tag, updatedAt: item.updatedAt });
      pageToken = page.nextPageToken;
    } while (pageToken && images.length < MAX_IMAGES);
    images.sort((a, b) => b.updatedAt - a.updatedAt);
    return { ok: true, images: images.slice(0, MAX_IMAGES) };
  } finally {
    modal.close();
  }
}

async function handle(request: LauncherRequest): Promise<LauncherResponse> {
  if (request.kind === "verify") {
    const modal = client(request.credentials);
    try {
      const modalApp = await app(modal, request.credentials);
      const image = request.image?.trim();
      if (image && sourceOf(image, request.imageSource) === "modal") {
        const environment = request.credentials.environment
          ? { environment: request.credentials.environment }
          : {};
        try {
          await baseImage(modal, image, environment, "modal");
        } catch (error) {
          if (!(error instanceof NotFoundError)) throw error;
          return {
            ok: false,
            reason: "image",
            message: `Your Modal account has no Image ${image.startsWith("im-") ? "with id" : "named"} ${image}.`,
          };
        }
      }
      return { ok: true, appId: modalApp.appId };
    } finally {
      modal.close();
    }
  }
  if (request.kind === "environments") {
    const modal = client(request.credentials);
    try {
      const { items } = await modal.cpClient.environmentList({});
      return {
        ok: true,
        environments: items.map((item) => ({ name: item.name, default: item.default })),
      };
    } finally {
      modal.close();
    }
  }
  if (request.kind === "images") return listImages(request);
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
