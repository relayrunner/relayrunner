import { api } from "@/lib/api";
import type { DeadLetter, DeadLetterFilter, DeadLetterPage } from "@relayrunner/api-types";
export type { DeadLetter, DeadLetterFilter, DeadLetterPage };

const BASE = "/admin/webhooks/dead-letters";

export function listDeadLetters(cursor?: string) {
  return api<DeadLetterPage>(cursor ? `${BASE}?cursor=${encodeURIComponent(cursor)}` : BASE);
}

export function replayDeadLetter(id: string) {
  return api<{ replayed: DeadLetter }>(`${BASE}/${encodeURIComponent(id)}/replay`, {
    method: "POST",
  });
}

export function discardDeadLetter(id: string) {
  return api<{ discarded: string }>(`${BASE}/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function replayMatching(filter: DeadLetterFilter) {
  return api<{ replayed: string[]; more: boolean }>(`${BASE}/replay`, {
    method: "POST",
    body: JSON.stringify(filter),
  });
}
