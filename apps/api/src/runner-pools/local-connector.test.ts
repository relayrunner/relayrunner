import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { relayInputs } from "@relayrunner/runner-order";
import { expect, test, vi } from "vitest";
import { app } from "../app.ts";
import { createDb } from "../db/index.ts";
import { Router } from "../durable-objects/router.ts";
import { memoryState } from "../durable-objects/test-state.ts";
import { upsertRepositories } from "../github/repositories.ts";
import { call, createTestEnv, createWorkspace, signIn } from "../testing.ts";
import { installTestLink } from "./test-link.ts";

vi.mock("../github/github-app.ts", async (original) => ({
  ...(await original<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "fixture",
}));

const image = process.env.RELAYRUNNER_CONNECTOR_ARC_IMAGE ?? "";
const platform = process.env.RELAYRUNNER_CONNECTOR_ARC_PLATFORM;
const pools = "/runner-pools";
const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";

function kubernetes(
  path: string,
  { assigned, running }: { assigned: number; running: number },
  label: string,
) {
  const apiVersion = "actions.github.com/v1alpha1";
  const base = `/apis/${apiVersion}/namespaces/runners`;
  const labels = {
    "actions.github.com/organization": "example",
    "actions.github.com/scale-set-name": "linux",
    "actions.github.com/scale-set-namespace": "runners",
  };
  const metadata = { name: "linux", namespace: "runners", labels };
  const owner = (kind: string, uid: string) => [
    { kind, uid, name: "linux", apiVersion, controller: true },
  ];
  const phase = "Running";
  switch (path) {
    case `${base}/autoscalingrunnersets/linux`:
      return {
        metadata: { ...metadata, generation: 1, uid: "scale" },
        spec: { maxRunners: 6, runnerScaleSetName: label, runnerGroup: "Builds" },
        status: { phase, observedGeneration: 1 },
      };
    case `${base}/ephemeralrunnersets/linux`:
      return {
        metadata: {
          ...metadata,
          uid: "workers",
          ownerReferences: owner("AutoscalingRunnerSet", "scale"),
        },
        spec: assigned ? { replicas: assigned } : {},
        status: { phase },
      };
    case "/api/v1/namespaces/system/pods":
      return {
        items: [
          {
            metadata: {
              namespace: "system",
              labels: { ...labels, "app.kubernetes.io/component": "runner-scale-set-listener" },
              ownerReferences: owner("AutoscalingListener", "listener"),
            },
            status: { phase, conditions: [{ type: "Ready", status: "True" }] },
          },
        ],
      };
    case `${base}/ephemeralrunners`:
      return {
        items: Array.from({ length: running }, (_, i) => ({
          metadata: {
            ...metadata,
            name: "worker" + i,
            ownerReferences: owner("EphemeralRunnerSet", "workers"),
          },
          status: { phase, ready: true, jobId: String(i + 1) },
        })),
      };
  }
}

function loopbackTLS() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = privateKey.export({ type: "pkcs8", format: "pem" });
  const cert = execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-x509",
      "-key",
      "/dev/stdin",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { input: key, stdio: ["pipe", "pipe", "ignore"] },
  );
  return { key, cert };
}

async function report(dir: string, port: number, id: string, token: string) {
  const args = [
    "run",
    "--pull=never",
    "--rm",
    "-i",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--network=host",
    ...(platform ? [`--platform=${platform}`] : []),
    `--volume=${dir}:${serviceAccount}:ro`,
    `--env=SSL_CERT_FILE=${serviceAccount}/ca.crt`,
    "--env=KUBERNETES_SERVICE_HOST=127.0.0.1",
    `--env=KUBERNETES_SERVICE_PORT=${port}`,
    "--",
    image,
    "--once",
    "--organization=example",
    "--namespace=runners",
    "--listener-namespace=system",
    "--scale-set=linux",
    `--relayrunner-url=https://127.0.0.1:${port}/api`,
    `--pool-id=${id}`,
    "--token-file=/dev/stdin",
  ];
  // Keep the disposable pool credential out of Docker arguments, files, and test diagnostics.
  const task = spawn("docker", args, { stdio: ["pipe", "ignore", "ignore"], timeout: 10_000 });
  const closed = once(task, "close");
  task.stdin.on("error", () => task.kill());
  task.stdin.end(token);
  const [code] = await closed;
  if (code !== 0) throw new Error(`Local ARC connector exited with code ${code}`);
}

test.runIf(image).for(["default", "link"] as const)(
  "local ARC image reports through the API and reserves cold slots up to the ceiling (%s)",
  { timeout: 50_000 },
  async (mode, { onTestFinished }) => {
    const env = await createTestEnv();
    if (mode === "link") installTestLink(env);
    const user = await signIn(env);
    const { cookie, workspace } = await createWorkspace(env, user.cookie, "Example", "example");
    const repo = { id: 501, fullName: "example/builds", private: true };
    await upsertRepositories(createDb(env.DB), workspace.installationId, [repo], new Date());
    const response = await call(env, pools, cookie, {
      name: "Demo pool",
      slots: 5,
      ...(mode === "link" && { coordination: mode }),
      routing: { repositoryId: repo.id, runnerGroupId: 71 },
    });
    expect(response.status).toBe(201);
    const {
      id,
      token,
      routing: { label },
    } = (await response.json()) as {
      id: string;
      token: string;
      routing: { label: string };
    };

    const tls = loopbackTLS();
    const dir = mkdtempSync(join(tmpdir(), "arc-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "token"), "fixture");
    writeFileSync(join(dir, "ca.crt"), tls.cert);
    let state = { assigned: 0, running: 0 };
    const statuses: number[] = [];
    await using server = createServer(tls, async (req, res) => {
      const path = req.url!.split("?")[0];
      const authorization = req.headers.authorization ?? "";
      if (req.method === "GET" && authorization === "Bearer fixture") {
        const data = kubernetes(path, state, label);
        if (data)
          return res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify(data));
      }
      if (req.method !== "PUT" || path !== `/api${pools}/${id}/status`)
        return res.writeHead(404).end();
      const init = {
        method: "PUT",
        headers: { "content-type": req.headers["content-type"] ?? "", authorization },
        body: Readable.toWeb(req),
        duplex: "half" as const,
      };
      const result = await app.request(path, init, env);
      statuses.push(result.status);
      res.writeHead(result.status).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback TCP port");

    for (const [assigned, running, available] of [
      [0, 0, 5],
      [3, 2, 2],
      [3, 3, 2],
      [0, 0, 5],
    ]) {
      state = { assigned, running };
      await report(dir, address.port, id, token);
      expect(statuses.splice(0)).toEqual([204]);
      const result = await call(env, pools, cookie);
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        pools: [{ id, status: "ready", available, capacity: { slots: 5, assigned, running } }],
      });
    }

    const group = "https://api.github.com/orgs/example/actions/runner-groups/71";
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === group)
        return Response.json({
          id: 71,
          name: "Builds",
          visibility: "selected",
          restricted_to_workflows: false,
          allows_public_repositories: false,
        });
      if (url.startsWith(group + "/repositories?"))
        return Response.json({ repositories: [{ id: repo.id }] });
      throw new Error("Unexpected GitHub request");
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const router = new Router(memoryState().ctx as never, env);
    const picks = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        router.route({
          workspaceId: workspace.id,
          installationId: workspace.installationId,
          repo: repo.fullName,
          repositoryId: repo.id,
          private: repo.private,
          runId: i + 1,
          runAttempt: 1,
          startedBy: null,
          triggeredBy: null,
          ...relayInputs({ machine: [label], github: ["ubuntu-latest"] }),
        }),
      ),
    );
    expect(picks.filter((pick) => pick.runner === label)).toHaveLength(5);
    expect(picks.filter((pick) => pick.runner === "ubuntu-latest")).toHaveLength(1);
    expect(await (await call(env, pools, cookie)).json()).toMatchObject({
      pools: [{ id, held: 5, available: 0 }],
    });
  },
);
