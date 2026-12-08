// Experiment: can Modal directory snapshots stand in for a sticky disk? Builds a small Docker
// image in one sandbox, snapshots only /var/lib/docker (never the whole filesystem, so secrets and
// the workspace stay behind), then mounts that snapshot in a fresh sandbox and builds again.
// Prints timings for each step. Uses the relayrunner-ci-docker image (scripts/publish-image.ts).
//
//   MODAL_PROFILE=<profile> node scripts/snapshot-experiment.ts
import { ModalClient, type Image, type Sandbox } from "modal";
import { MODAL_APP } from "../src/protocol.ts";

const DOCKERFILE = `FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json .
RUN npm install --no-audit --no-fund
COPY index.js .
CMD ["node", "index.js"]`;
const PACKAGE = JSON.stringify({
  name: "snapshot-experiment",
  private: true,
  dependencies: {
    esbuild: "0.25.0",
    typescript: "5.7.3",
    lodash: "4.17.21",
    zod: "3.24.1",
    express: "4.21.2",
  },
});
const DAY = 24 * 60 * 60 * 1000;

const modal = new ModalClient();
const sandboxes: Sandbox[] = [];

async function timed<T>(label: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await work();
  } finally {
    console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s  ${label}`);
  }
}

async function sh(sb: Sandbox, script: string): Promise<string> {
  const proc = await sb.exec(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    proc.stdout.readText(),
    proc.stderr.readText(),
    proc.wait(),
  ]);
  if (code !== 0) throw new Error(`exit ${code}: ${script}\n${out}\n${err}`.slice(0, 2000));
  return out.trim();
}

async function sandbox(image: Image, app: Awaited<ReturnType<typeof modal.apps.fromName>>) {
  const sb = await modal.sandboxes.create(app, image, {
    runtime: "vm",
    command: ["sleep", "1800"],
    timeoutMs: 1800_000,
    tags: { purpose: "snapshot-experiment" },
  });
  sandboxes.push(sb);
  return sb;
}

const writeApp = `mkdir -p /tmp/app && cd /tmp/app && cat > Dockerfile <<'EOF'
${DOCKERFILE}
EOF
echo '${PACKAGE}' > package.json && echo 'console.log("hi", process.argv.length)' > index.js`;
const build = `cd /tmp/app && docker build -q -t app . >/dev/null && docker images -q app`;
const driver = `docker info -f '{{.Driver}}'`;

try {
  const app = await modal.apps.fromName(MODAL_APP, { createIfMissing: true });
  const base = await modal.images.fromName("relayrunner-ci-docker");

  console.log("-- run 1: cold sandbox, build, snapshot /var/lib/docker");
  const one = await timed("create sandbox", () => sandbox(base, app));
  await timed("dockerd start (empty)", () => sh(one, "/opt/relayrunner/dockerd.sh start"));
  await sh(one, writeApp);
  await timed("docker build (cold)", () => sh(one, build));
  console.log(
    "        size:",
    await sh(one, "du -sh /var/lib/docker | cut -f1; find /var/lib/docker | wc -l"),
  );
  await timed("dockerd stop", () => sh(one, "/opt/relayrunner/dockerd.sh stop"));
  const snap1 = await timed("snapshotDirectory /var/lib/docker", () =>
    one.snapshotDirectory("/var/lib/docker", { ttlMs: DAY, timeoutMs: 300_000 }),
  );
  console.log("        image:", snap1.imageId);
  await one.terminate();

  console.log("-- run 2a: fresh sandbox, mount the snapshot AT /var/lib/docker, dockerd on it");
  const two = await timed("create sandbox", () => sandbox(base, app));
  await sh(two, "rm -rf /var/lib/docker && mkdir -p /var/lib/docker");
  await timed("mountImage /var/lib/docker", () => two.mountImage("/var/lib/docker", snap1));
  let direct = false;
  try {
    await timed("dockerd start (on mount)", () => sh(two, "/opt/relayrunner/dockerd.sh start"));
    console.log("        driver:", await sh(two, driver));
    await sh(two, writeApp);
    await timed("docker build (warm, on mount)", () => sh(two, build));
    direct = true;
  } catch (error) {
    console.log("        dockerd on the mounted snapshot failed:", String(error).slice(0, 600));
    console.log(await sh(two, "grep -iE 'level=(error|fatal)' /tmp/dockerd.log | tail -5 || true"));
  }

  console.log("-- run 2b: fresh sandbox, mount the snapshot elsewhere and copy it to local disk");
  const three = await timed("create sandbox", () => sandbox(base, app));
  await timed("mountImage /mnt/snap", () => three.mountImage("/mnt/snap", snap1));
  await timed("cp -a to /var/lib/docker", () =>
    sh(three, "rm -rf /var/lib/docker && cp -a /mnt/snap /var/lib/docker"),
  );
  await timed("dockerd start (restored)", () => sh(three, "/opt/relayrunner/dockerd.sh start"));
  console.log("        driver:", await sh(three, driver));
  await sh(three, writeApp);
  await timed("docker build (warm, copied)", () => sh(three, build));

  console.log("-- run 3: change one layer, snapshot again (is a re-snapshot incremental?)");
  const target = direct ? two : three;
  await sh(target, `cd /tmp/app && echo 'console.log("changed")' > index.js`);
  await timed("docker build (one layer changed)", () => sh(target, build));
  await timed("dockerd stop", () => sh(target, "/opt/relayrunner/dockerd.sh stop"));
  const snap2 = await timed("snapshotDirectory /var/lib/docker (second)", () =>
    target.snapshotDirectory("/var/lib/docker", { ttlMs: DAY, timeoutMs: 300_000 }),
  );
  console.log("        image:", snap2.imageId);
} finally {
  await Promise.allSettled(sandboxes.map((sb) => sb.terminate()));
  modal.close();
}
