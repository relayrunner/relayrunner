// Builds the relayrunner-ci-docker Image (images/ci-docker) in a Modal account and publishes it
// under that name, so `runs-on: [relayrunner-modal, modal-image-relayrunner-ci-docker]` starts from
// it. It stands in for a customer's own Image: GitHub's runner plus Docker plus cache hooks.
//
//   MODAL_PROFILE=<profile> node scripts/publish-image.ts
import { ModalClient } from "modal";
import { MODAL_APP } from "../src/protocol.ts";
import { DEFAULT_BASE, runnerLayer } from "../src/runner-image.ts";

const NAME = "relayrunner-ci-docker";

const modal = new ModalClient();
try {
  const app = await modal.apps.fromName(MODAL_APP, { createIfMissing: true });
  const started = Date.now();
  const image = await modal.images
    .fromRegistry(DEFAULT_BASE)
    .dockerfileCommands(runnerLayer())
    .build(app);
  await image.publish(NAME);
  console.log(
    `published ${NAME} (${image.imageId}) in ${Math.round((Date.now() - started) / 1000)}s`,
  );
} finally {
  modal.close();
}
