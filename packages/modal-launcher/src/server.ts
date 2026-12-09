// The Modal launcher container's server (Dockerfile). The API's ModalLauncher Durable Object starts
// the container and POSTs requests to /run. Each request carries the workspace's Modal token and
// makes a fresh Modal client with it, so no credentials outlive the request.
//
// Modal's JS SDK speaks gRPC over node:http2, which Workers don't have; that's why this runs in a
// container. Node runs this file as TypeScript directly (type stripping), so it uses no TS-only
// syntax.

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { type App, type Image, ModalClient, NotFoundError, type Sandbox, type Secret } from "modal";
import { baseImage, runnerImage, sourceOf } from "./runner-image.ts";
import {
  type LauncherRequest,
  type LauncherResponse,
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
const RUNNER_THEN_SYNC = `if [ -x /opt/relayrunner/start.sh ]; then /opt/relayrunner/start.sh; else /home/runner/run.sh --jitconfig "$RUNNER_JIT_CONFIG"; fi; code=$?; sync ${CACHE_VOLUME_PATH} 2>/dev/null || sync; exit $code`;

// Snapshot mode (StartRequest.snapshotCache). The image's start script waits for `mounted` before it
// starts Docker; its after-job hook writes `ready` ("save" or "skip") and waits for `saved`.
const SNAPSHOT_PATH = "/var/lib/docker";
const SNAPSHOT_FLAGS = "/tmp/relayrunner-cache";
// Each save renews it, so a repo's cache goes away a week after its last trusted job, as
// Blacksmith's sticky disks do.
const SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SNAPSHOT_TIMEOUT_MS = 120_000;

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
    const image =
      typeof request.image === "string"
        ? modal.images.fromRegistry(request.image)
        : "runner" in request.image
          ? await runnerImage(
              modal,
              modalApp,
              request.image.runner,
              environment,
              request.image.source,
            )
          : await modal.images.fromName(request.image.name, environment);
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
  if (request.cacheVolume) {
    const volume = await modal.volumes.fromName(request.cacheVolume.name, {
      createIfMissing: true,
      version: 2,
      ...environment,
    });
    volumes[CACHE_VOLUME_PATH] = volume.withMountOptions({
      readOnly: request.cacheVolume.readOnly,
    });
  }
  const sandbox = await modal.sandboxes.create(modalApp, image, {
    command: ["/bin/bash", "-c", request.cacheVolume ? RUNNER_THEN_SYNC : RUNNER_COMMAND],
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
      ...(request.snapshotCache ? { RELAYRUNNER_CACHE_MODE: "snapshot" } : {}),
      ...(request.cacheVolume
        ? {
            RELAYRUNNER_CACHE_MODE: "volume",
            RELAYRUNNER_CACHE_DIR: CACHE_VOLUME_PATH,
            ...(request.cacheVolume.readOnly ? {} : { RELAYRUNNER_CACHE_SAVE: "1" }),
          }
        : {}),
    },
    tags: { [WORKSPACE_TAG]: request.workspaceId, [JOB_TAG]: String(request.jobId) },
  });
  if (request.cacheAgent) void runCacheAgent(request, sandbox.sandboxId);
  if (request.snapshotCache) {
    await mountSnapshot(modal, sandbox, request.snapshotCache.name, environment);
    if (request.cacheSave) void saveSnapshotAfterJob(request, sandbox.sandboxId);
  }
  return { ok: true as const, sandboxId: sandbox.sandboxId, running: live + 1 };
}

// Writes one of the snapshot-mode flag files in the sandbox.
async function flag(sandbox: Sandbox, name: string, text: string) {
  const proc = await sandbox.exec(
    [
      "bash",
      "-c",
      `mkdir -p ${SNAPSHOT_FLAGS} && printf '%s' "$0" > ${SNAPSHOT_FLAGS}/${name}`,
      text,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  await proc.wait();
}

// Mounts the repo's last snapshot before the job starts. A failure only costs the job its cache.
async function mountSnapshot(
  modal: ModalClient,
  sandbox: Sandbox,
  name: string,
  environment: { environment?: string },
) {
  const started = Date.now();
  let status: string;
  try {
    const image = await modal.images.fromName(name, environment);
    await (await sandbox.exec(["mkdir", "-p", SNAPSHOT_PATH])).wait();
    await sandbox.mountImage(SNAPSHOT_PATH, image);
    status = `restored snapshot ${image.imageId} in ${seconds(started)}s`;
  } catch (error) {
    status =
      error instanceof NotFoundError
        ? "cold (no snapshot saved for this repo yet)"
        : `couldn't mount the snapshot: ${error instanceof Error ? error.message : String(error)}`;
  }
  await flag(sandbox, "mounted", status).catch(() => {});
  console.log(`[snapshot] ${name}: ${status}`);
}

// Runs in the background for the life of the job: once the after-job hook has stopped Docker and
// asked for a save, snapshots /var/lib/docker and publishes it as the repo's cache. Only jobs the
// API trusts to save get this, and it happens outside the sandbox, so a job can't save on its own.
async function saveSnapshotAfterJob(request: StartRequest, sandboxId: string) {
  const name = request.snapshotCache!.name;
  const modal = client(request.credentials);
  try {
    const sandbox = await modal.sandboxes.fromId(sandboxId);
    const waiting = await sandbox.exec(
      [
        "bash",
        "-c",
        `until [ -f ${SNAPSHOT_FLAGS}/ready ]; do sleep 0.2; done; cat ${SNAPSHOT_FLAGS}/ready`,
      ],
      { stdout: "pipe", stderr: "ignore", timeoutMs: request.timeoutMs },
    );
    const [answer] = await Promise.all([waiting.stdout.readText(), waiting.wait()]);
    if (answer.trim() !== "save") return;
    const started = Date.now();
    let result: string;
    try {
      const image = await sandbox.snapshotDirectory(SNAPSHOT_PATH, {
        ttlMs: SNAPSHOT_TTL_MS,
        timeoutMs: SNAPSHOT_TIMEOUT_MS,
      });
      const snapshotted = seconds(started);
      await image.publish(name);
      result = `saved snapshot ${image.imageId} (snapshot ${snapshotted}s, publish ${seconds(started)}s total)`;
    } catch (error) {
      result = `snapshot failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    console.log(`[snapshot] ${name}: ${result}`);
    await flag(sandbox, "saved", result);
  } catch (error) {
    // The sandbox ended first (job cancelled, timed out), or Modal was unreachable.
    console.log(
      `[snapshot] ${name}: no save: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    modal.close();
  }
}

// The cache agent (StartRequest.cacheAgent): for the life of the job, the launcher follows a request
// file in the sandbox. The cache action appends one JSON line per request, and the agent answers each
// in its own file:
//   {"id":"1","op":"mount","key":"npm","path":"/root/.npm"}   mount the key's last snapshot (or an
//                                                             empty directory) at path
//   {"id":"2","op":"snapshot","key":"npm","path":"/root/.npm"} snapshot path and publish it as the
//                                                             key's cache; only when the job may save
// Snapshots are taken out here, with the workspace's token, so a job can ask but never save alone.
const AGENT_DIR = "/tmp/relayrunner-cache";

interface AgentRequest {
  id: string;
  op: "mount" | "snapshot";
  key: string;
  path: string;
}

// One published Image per repo and key. Modal names allow letters, digits, `-`, `_` and `.`.
function cacheImageName(prefix: string, key: string) {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 12);
  const slug = key
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .slice(0, 16);
  return `${prefix.slice(0, 64 - slug.length - hash.length - 2)}-${slug}-${hash}`;
}

async function writeAgentFile(sandbox: Sandbox, name: string, body: string) {
  const proc = await sandbox.exec(
    [
      "bash",
      "-c",
      `mkdir -p ${AGENT_DIR} && printf '%s' "$0" | base64 -d > ${AGENT_DIR}/${name}.tmp && mv ${AGENT_DIR}/${name}.tmp ${AGENT_DIR}/${name}`,
      Buffer.from(body).toString("base64"),
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  await proc.wait();
}

async function answerAgent(
  modal: ModalClient,
  sandbox: Sandbox,
  request: StartRequest,
  ask: AgentRequest,
  environment: { environment?: string },
) {
  const name = cacheImageName(request.cacheAgent!.prefix, ask.key);
  const started = Date.now();
  if (ask.op === "mount") {
    let image;
    try {
      image = await modal.images.fromName(name, environment);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    await sandbox.mountImage(ask.path, image);
    return {
      ok: true,
      state: image ? "warm" : "cold",
      image: image?.imageId,
      seconds: seconds(started),
    };
  }
  if (!request.cacheSave)
    return { ok: false, skipped: "this job can't save the cache (untrusted ref)" };
  const image = await sandbox.snapshotDirectory(ask.path, {
    ttlMs: SNAPSHOT_TTL_MS,
    timeoutMs: SNAPSHOT_TIMEOUT_MS,
  });
  const snapshotted = seconds(started);
  await image.publish(name);
  return {
    ok: true,
    image: image.imageId,
    snapshotSeconds: snapshotted,
    seconds: seconds(started),
  };
}

async function handleAgentLine(
  modal: ModalClient,
  sandbox: Sandbox,
  request: StartRequest,
  line: string,
  environment: { environment?: string },
) {
  let ask: AgentRequest;
  try {
    ask = JSON.parse(line) as AgentRequest;
  } catch {
    return;
  }
  if (!/^[\w.-]{1,32}$/.test(ask.id) || !ask.path?.startsWith("/") || !ask.key) return;
  let answer: Record<string, unknown>;
  try {
    answer = await Promise.race([
      answerAgent(modal, sandbox, request, ask, environment),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`${ask.op} took over 60s`)), 60_000),
      ),
    ]);
  } catch (error) {
    answer = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  console.log(`[cache-agent] job ${request.jobId} ${ask.op} ${ask.key}: ${JSON.stringify(answer)}`);
  // Retried: a failed write would leave the action waiting for an answer that never comes.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await within(
        15_000,
        "writing the answer",
        writeAgentFile(sandbox, `done-${ask.id}`, JSON.stringify(answer)),
      );
      return;
    } catch {}
  }
}

// Rejects if work takes longer than ms, so one stuck Modal call can't stall the agent.
function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} took over ${ms / 1000}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Reads the request lines after the first `handled` with one short exec.
async function readRequests(sandbox: Sandbox, handled: number) {
  const proc = await sandbox.exec(
    [
      "bash",
      "-c",
      `[ -e ${AGENT_DIR}/requests ] || exit 0; tail -n +$0 ${AGENT_DIR}/requests`,
      String(handled + 1),
    ],
    { stdout: "pipe", stderr: "ignore", timeoutMs: 10_000 },
  );
  const [out, code] = await Promise.all([proc.stdout.readText(), proc.wait()]);
  if (code !== 0) throw new Error(`reading requests exited ${code}`);
  // Only whole lines: a line still being written waits for the next read.
  return out
    .slice(0, out.lastIndexOf("\n") + 1)
    .split("\n")
    .filter(Boolean);
}

// Polls the sandbox's request file twice a second for as long as the sandbox runs. Short execs,
// each with a time limit, rather than one long stream: Docker resetting the sandbox's network can
// silently kill a long one.
async function runCacheAgent(request: StartRequest, sandboxId: string) {
  const modal = client(request.credentials);
  const environment = request.credentials.environment
    ? { environment: request.credentials.environment }
    : {};
  const deadline = Date.now() + request.timeoutMs;
  let failures = 0;
  try {
    const sandbox = await within(30_000, "finding the sandbox", modal.sandboxes.fromId(sandboxId));
    await within(
      30_000,
      "writing the agent file",
      writeAgentFile(sandbox, "agent", JSON.stringify({ save: !!request.cacheSave })),
    );
    let handled = 0;
    let rounds = 0;
    while (Date.now() < deadline) {
      if (++rounds % 20 === 0)
        console.log(`[cache-agent] job ${request.jobId} alive, ${handled} request(s) handled`);
      try {
        const exit = await within(15_000, "polling the sandbox", sandbox.poll());
        if (exit !== null) {
          console.log(`[cache-agent] job ${request.jobId} sandbox exited (${exit}), agent done`);
          break;
        }
        const lines = await within(15_000, "reading requests", readRequests(sandbox, handled));
        for (const line of lines) {
          handled++;
          await handleAgentLine(modal, sandbox, request, line, environment);
        }
        failures = 0;
      } catch (error) {
        failures++;
        console.log(
          `[cache-agent] job ${request.jobId} poll failed (${failures}): ${error instanceof Error ? error.message : String(error)}`,
        );
        if (failures >= 20) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  } catch (error) {
    console.log(
      `[cache-agent] job ${request.jobId} ended: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    modal.close();
  }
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

const seconds = (since: number) => ((Date.now() - since) / 1000).toFixed(1);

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
