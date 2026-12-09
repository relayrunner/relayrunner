// SHAPING PROTOTYPE ONLY (not for merge): dead-end check mock, ?proto=a|ok|save. Sample data.
import { CircleCheckIcon, TriangleAlertIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

export const proto = () => new URLSearchParams(window.location.search).get("proto");

type DeadEnd = {
  job: string;
  where: string;
  shape: string;
  why: React.ReactNode;
  fix: string;
};

const code = (s: string) => (
  <code className="rounded bg-muted px-1 py-px font-mono text-[11px] text-foreground">{s}</code>
);

const DEAD_ENDS: DeadEnd[] = [
  {
    job: "Deploy",
    where: "acme/app · Release",
    shape: "Linux · 4 vCPU",
    why: (
      <>
        Its relay only sets {code("machine")}, so it fails whenever your machines are offline or
        busy. No cloud runner can take it.
      </>
    ),
    fix: "Add GitHub fallback",
  },
  {
    job: "Build (Intel)",
    where: "acme/app · Desktop",
    shape: "macOS · x64",
    why: <>No runner in your order has Intel macOS. It fails every time.</>,
    fix: "Add a runner",
  },
  {
    job: "Lint",
    where: "acme/site · CI",
    shape: "Linux · 2 vCPU",
    why: (
      <>
        Its relay only sets {code("warpbuild")}, and WarpBuild isn't in your order. It fails every time.
      </>
    ),
    fix: "Add WarpBuild",
  },
];

/** The end of the chain: what happens to jobs no step can take. */
export function EndOfLine({ ok = false }: { ok?: boolean }) {
  return (
    <div className="grid">
      <div className="flex min-h-7 items-stretch gap-2.5 pl-[19px]">
        <span aria-hidden className="w-px shrink-0 bg-border" />
        <span className="flex items-center py-1 text-xs text-muted-foreground">
          When no step can take a job
        </span>
      </div>
      {ok ? (
        <div className="flex items-center gap-3 rounded-xl border border-dashed px-4 py-3 text-sm">
          <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-[var(--rr-go)]" />
          <p className="min-w-0 flex-1">
            <span className="font-medium">Every job has somewhere to run.</span>{" "}
            <span className="text-muted-foreground">
              All 14 jobs seen in the last 14 days fit at least one step that's always there.
            </span>
          </p>
        </div>
      ) : (
        <div className="grid gap-3 rounded-xl border border-dashed border-[var(--rr-run)] px-4 py-3.5 text-sm">
          <div className="flex items-start gap-3">
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-[var(--rr-run)]" />
            <p className="min-w-0 flex-1">
              <span className="font-medium">3 jobs have nowhere to run.</span>{" "}
              <span className="text-muted-foreground">
                Going by the last 14 days, no step in this order can always take them, so they'll
                fail with "no eligible runner".
              </span>
            </p>
          </div>
          <ul className="grid divide-y rounded-lg border">
            {DEAD_ENDS.map((d) => (
              <li key={d.job} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5">
                <div className="grid min-w-0 flex-1 gap-0.5">
                  <span className="text-[13px] font-medium">
                    {d.job}{" "}
                    <span className="font-normal text-muted-foreground">
                      {d.where} · {d.shape}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">{d.why}</span>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline">
                    {d.fix}
                  </Button>
                  <Button size="sm" variant="ghost" className="text-muted-foreground">
                    Leave it
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** The save bar names what an edit does to jobs before it's saved. */
export function SaveConsequence() {
  return (
    <div className="sticky bottom-4 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--rr-run)] bg-secondary px-4 py-2.5 shadow-lg">
      <span role="status" className="flex items-center gap-2 text-sm">
        <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-[var(--rr-run)]" />
        <span>
          Turning off GitHub-hosted leaves{" "}
          <span className="font-medium">5 jobs</span> with nowhere to run.
        </span>
      </span>
      <div className="flex gap-2">
        <Button size="sm" variant="ghost">
          Discard
        </Button>
        <Button size="sm" variant="outline">
          Save anyway
        </Button>
      </div>
    </div>
  );
}
