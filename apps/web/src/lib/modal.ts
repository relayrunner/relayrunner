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
  maxSandboxes: number;
};

export type ModalSettings = {
  tokenId: string;
  /** Blank keeps the saved secret. */
  tokenSecret?: string;
  environment?: string;
  /** Blank: GitHub's runner image. */
  image?: string;
  maxSandboxes: number;
};

export const getModalConnection = () => api<ModalConnection>("/modal");

export const saveModalConnection = (settings: ModalSettings) =>
  api<ModalConnection>("/modal", { method: "PUT", body: JSON.stringify(settings) });

export const removeModalConnection = () => api<ModalConnection>("/modal", { method: "DELETE" });
