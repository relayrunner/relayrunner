// Webhook dead letters (operator /api/dev/webhooks, apps/api/src/ingest/dead-letters.ts).

export interface DeadLetter {
  // `<YYYY-MM-DD>_<delivery-id>`: names the object without a slash, so it fits in a URL segment.
  id: string;
  deliveryId: string;
  event: string;
  action: string | null;
  repository: string | null;
  installationId: number | null;
  attempts: number;
  deadLetteredAt: string;
  lastError: string | null;
}

export interface DeadLetterFilter {
  event?: string;
  repository?: string;
}

export interface DeadLetterPage {
  deadLetters: DeadLetter[];
  // The day (YYYY-MM-DD) the next page starts from, or null when there are no older days.
  nextCursor: string | null;
}
