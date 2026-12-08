// Builds the relayrunner-ci-docker Image (images/ci-docker) in a Modal account and publishes it
// under that name, so `runs-on: [relayrunner-modal, modal-image-relayrunner-ci-docker]` starts from
// it. It stands in for a customer's own Image: GitHub's runner plus Docker plus cache hooks.
//
//   MODAL_PROFILE=<profile> node scripts/publish-image.ts
import { readFileSync } from "node:fs";
import { ModalClient } from "modal";
import { MODAL_APP } from "../src/protocol.ts";

const NAME = "relayrunner-ci-docker";
const BASE = "ghcr.io/actions/actions-runner:2.338.2";
const DOCKER = "27.5.1";
const BUILDX = "0.21.2";
const FILES = [
  "start.sh",
  "dockerd.sh",
  "restore.sh",
  "save.sh",
  "fingerprint.sh",
  "snapshot-status.sh",
  "snapshot-save.sh",
];

const dir = new URL("../images/ci-docker/", import.meta.url);
const copy = FILES.map((file) => {
  const body = readFileSync(new URL(file, dir)).toString("base64");
  return `RUN echo ${body} | base64 -d > /opt/relayrunner/${file} && chmod +x /opt/relayrunner/${file}`;
});

const modal = new ModalClient();
try {
  const app = await modal.apps.fromName(MODAL_APP, { createIfMissing: true });
  const started = Date.now();
  const image = await modal.images
    .fromRegistry(BASE)
    .dockerfileCommands([
      "USER root",
      "RUN apt-get update && apt-get install -y --no-install-recommends iptables zstd bc && rm -rf /var/lib/apt/lists/*",
      `RUN curl -fsSL https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER}.tgz | tar -xz --strip-components=1 -C /usr/local/bin`,
      `RUN mkdir -p /usr/local/lib/docker/cli-plugins && curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-buildx https://github.com/docker/buildx/releases/download/v${BUILDX}/buildx-v${BUILDX}.linux-amd64 && chmod +x /usr/local/lib/docker/cli-plugins/docker-buildx`,
      "RUN mkdir -p /opt/relayrunner",
      ...copy,
    ])
    .build(app);
  await image.publish(NAME);
  console.log(
    `published ${NAME} (${image.imageId}) in ${Math.round((Date.now() - started) / 1000)}s`,
  );
} finally {
  modal.close();
}
