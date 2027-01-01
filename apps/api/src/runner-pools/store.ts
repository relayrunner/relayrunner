import { AppError } from "@relayrunner/errors";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { poolLabel } from "./label.ts";
import { isPoolStatusFresh, type PoolStatus } from "./status.ts";

const pool = schema.runnerPool;

// Order by the connector's observation time, including sub-millisecond precision.
// Recheck the credential in the write in case an admin rotated it during the upload.
export async function savePoolStatus(db: Db, id: string, tokenHash: string, report: PoolStatus) {
  const authorized = and(
    eq(pool.id, id),
    eq(pool.tokenHash, tokenHash),
    isNull(pool.linkGeneration),
  );
  const next = reportFields(report);
  const [updated] = await db
    .update(pool)
    .set(next)
    .where(and(authorized, or(isNull(pool.observedAt), lt(pool.observedAt, report.observedAt))))
    .returning({ id: pool.id });
  if (updated) return;

  // An exact replay succeeds without extending the original report's lifetime.
  const [latest] = await db.select().from(pool).where(authorized).limit(1);
  if (!latest) throw new AppError("INVALID_TOKEN");
  if (!sameReport(latest, report)) throw new AppError("RUNNER_POOL_STATUS_CONFLICT");
}

function reportFields(report: PoolStatus | null) {
  return {
    observedAt: report?.observedAt ?? null,
    sampledAt: report?.sampledAt ?? null,
    status: report?.status ?? null,
    reportedSlots: report?.capacity?.slots ?? null,
    assigned: report?.capacity?.assigned ?? null,
    running: report?.capacity?.running ?? null,
  };
}

export function sameReport(stored: typeof pool.$inferSelect | PoolStatus, report: PoolStatus) {
  const previous = "reportedSlots" in stored ? stored : reportFields(stored);
  const next = reportFields(report);
  return (
    previous.observedAt === next.observedAt &&
    previous.sampledAt === next.sampledAt &&
    previous.status === next.status &&
    previous.reportedSlots === next.reportedSlots &&
    previous.assigned === next.assigned &&
    previous.running === next.running
  );
}

export function presentLinkedPool(
  row: typeof pool.$inferSelect,
  now: number,
  { report, held }: { report: PoolStatus | null; held: number },
) {
  return {
    ...presentPool({ ...row, ...reportFields(report) }, now, held),
    coordination: "link" as const,
  };
}

// Expire even when the connector stops sending. Only expose the registered ceiling
// and the effective capacity, never the credential hash.
export function presentPool(row: typeof pool.$inferSelect, now: number, held = 0) {
  const { id, name, slots, observedAt, sampledAt, reportedSlots, assigned, running } = row;
  const { repositoryId, runnerGroupId } = row;
  const fresh = observedAt !== null && isPoolStatusFresh(observedAt, sampledAt, now);
  const status = fresh ? (row.status ?? "unknown") : "unknown";
  const capacity =
    status === "ready" && reportedSlots !== null && assigned !== null && running !== null
      ? { slots: Math.min(slots, reportedSlots), assigned, running }
      : null;
  const available = capacity ? Math.max(0, capacity.slots - capacity.assigned - held) : 0;
  return {
    id,
    name,
    slots,
    observedAt,
    sampledAt,
    status,
    capacity,
    held,
    available,
    ...(repositoryId !== null &&
      runnerGroupId !== null && {
        routing: { repositoryId, runnerGroupId, label: poolLabel(id) },
      }),
  };
}
