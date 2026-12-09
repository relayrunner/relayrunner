import { describe, expect, it } from "vitest";
import type { App, ModalClient } from "modal";
import { runnerImage } from "./runner-image.ts";

// A Modal client whose named image can be republished: each build returns a new layer id for the
// base it was built on, and counts how many builds ran.
function fakeModal() {
  let current = "im-base1";
  const builds: string[] = [];
  const image = (imageId: string) => ({
    imageId,
    dockerfileCommands: () => ({
      build: async () => {
        builds.push(imageId);
        return { imageId: `im-layer-on-${imageId}` };
      },
    }),
  });
  const modal = {
    images: {
      fromName: async () => image(current),
      fromId: async (id: string) => image(id),
      fromRegistry: (tag: string) => image(`registry:${tag}`),
    },
  } as unknown as ModalClient;
  return { modal, builds, republish: (id: string) => (current = id) };
}

describe("runnerImage", () => {
  it("reuses the layer for the same Modal image, and builds again once the name is republished", async () => {
    const { modal, builds, republish } = fakeModal();
    const app = {} as App;
    const env = { environment: "republish-test" };
    expect((await runnerImage(modal, app, "team-ci", env)).imageId).toBe("im-layer-on-im-base1");
    expect((await runnerImage(modal, app, "team-ci", env)).imageId).toBe("im-layer-on-im-base1");
    expect(builds).toEqual(["im-base1"]);
    republish("im-base2");
    expect((await runnerImage(modal, app, "team-ci", env)).imageId).toBe("im-layer-on-im-base2");
    expect(builds).toEqual(["im-base1", "im-base2"]);
  });
});
