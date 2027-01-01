import { AppError } from "@relayrunner/errors";
import { z } from "zod";

const MAX_BYTES = 4096;
const count = z.int().min(0).max(2_147_483_647);
const capacity = z
  .strictObject({ slots: count.min(1), assigned: count, running: count })
  .refine((c) => c.running <= c.assigned);

// Use Date for the timezone conversion, preserving the connector's nanoseconds for ordering.
const instant = z.iso
  .datetime({ offset: true })
  .transform((value) => {
    const fraction = value.match(/\.(\d+)/)?.[1] ?? "";
    const seconds = new Date(value).toISOString().split(".")[0];
    return `${seconds}.${fraction.slice(0, 9).padEnd(9, "0")}Z`;
  })
  .pipe(z.iso.datetime({ precision: 9 }))
  .refine((value) => value !== "0001-01-01T00:00:00.000000000Z");
const times = z.object({ observedAt: instant, sampledAt: instant.optional() });
const observation = z
  .strictObject({
    ...times.shape,
    status: z.enum(["ready", "unavailable", "unknown"]),
    capacity: capacity.optional(),
  })
  .refine((o) => (o.status === "ready") === (o.capacity !== undefined));

export type PoolStatus = z.infer<typeof observation>;

export function poolStatusWindow(now: number) {
  const cutoff = new Date(now - 90_000).toISOString().replace("Z", "000000Z");
  const latest = new Date(now + 5_000).toISOString().replace("Z", "000000Z");
  return { cutoff, latest };
}

function fresh({ observedAt, sampledAt }: z.infer<typeof times>, now: number): boolean {
  const oldest = sampledAt ?? observedAt;
  const { cutoff, latest } = poolStatusWindow(now);
  return oldest <= observedAt && oldest > cutoff && observedAt <= latest;
}

export function isPoolStatusFresh(
  observedAt: string,
  sampledAt: string | null | undefined,
  now: number,
): boolean {
  const parsed = times.safeParse({ observedAt, sampledAt: sampledAt ?? undefined });
  return parsed.success && fresh(parsed.data, now);
}

async function readBody(request: Request): Promise<string> {
  const media = request.headers.get("content-type") ?? "";
  if (!/^application\/json(?:\s*;\s*[\w-]+\s*=\s*(?:[\w.+-]+|"[^"]*"))*$/i.test(media)) {
    throw new AppError("UNSUPPORTED_MEDIA_TYPE");
  }
  const length = request.headers.get("content-length");
  if (length !== null && !/^\d+$/.test(length)) throw new AppError("INVALID_REQUEST");
  if (Number(length) > MAX_BYTES) throw new AppError("PAYLOAD_TOO_LARGE");
  if (!request.body) throw new AppError("INVALID_REQUEST");

  const body = new Uint8Array(MAX_BYTES);
  let size = 0;
  for await (const chunk of request.body) {
    if (size + chunk.byteLength > MAX_BYTES) throw new AppError("PAYLOAD_TOO_LARGE");
    body.set(chunk, size);
    size += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body.subarray(0, size));
}

export async function parsePoolStatus(request: Request, now: number): Promise<PoolStatus> {
  try {
    const text = await readBody(request);
    const parsed = observation.safeParse(JSON.parse(text));
    if (!parsed.success || !fresh(parsed.data, now)) throw new AppError("INVALID_REQUEST");

    // JSON.parse collapses duplicate keys and converts 1.0 or 1e0 to integers.
    // Outside strings each colon denotes a field, even when its name used Unicode escapes.
    const syntax = text.replace(/"(?:[^"\\]|\\.)*"/g, "");
    const fields = Object.keys(parsed.data).length + Object.keys(parsed.data.capacity ?? {}).length;
    if (syntax.split(":").length - 1 !== fields || /[.eE]/.test(syntax)) {
      throw new AppError("INVALID_REQUEST");
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("INVALID_REQUEST");
  }
}
