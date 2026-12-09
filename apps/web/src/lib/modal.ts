import { api } from "@/lib/api";

/** The workspace's own Modal account (GET /api/modal), behind `provider-modal`. Never the secret. */
export type ModalConnection = {
  connected: boolean;
  tokenId: string | null;
  /** The token secret's last four characters. */
  secretHint: string | null;
  environment: string | null;
  /** The base image jobs start from: a Modal Image name or id, or a registry tag. Null: GitHub's runner image. */
  image: string | null;
  /** Where image points; null when it was saved without one. */
  imageSource: ModalImageSource | null;
  maxSandboxes: number;
};

/** modal: an Image in the workspace's Modal account. registry: a registry tag. */
export type ModalImageSource = "modal" | "registry";

export type ModalSettings = {
  tokenId: string;
  /** Blank keeps the saved secret. */
  tokenSecret?: string;
  environment?: string;
  /** Blank: GitHub's runner image. */
  image?: string;
  imageSource?: ModalImageSource;
  maxSandboxes: number;
};

export type ModalEnvironment = { name: string; default: boolean };
/** name is the full `name:tag`; updatedAt is seconds since the epoch. */
export type ModalImage = { name: string; updatedAt: number };

/** The saved token's Modal environments (managers only). */
export const listModalEnvironments = () =>
  api<{ items: ModalEnvironment[] }>("/modal/environments").then((r) => r.items);

/** The Images published under a name in a Modal environment, newest first (managers only). */
export const listModalImages = (environment: string) =>
  api<{ items: ModalImage[] }>(`/modal/images?environment=${encodeURIComponent(environment)}`).then(
    (r) => r.items,
  );

export const getModalConnection = () => api<ModalConnection>("/modal");

export const saveModalConnection = (settings: ModalSettings) =>
  api<ModalConnection>("/modal", { method: "PUT", body: JSON.stringify(settings) });

export const removeModalConnection = () => api<ModalConnection>("/modal", { method: "DELETE" });
