// A provider page's Evaluations tab: every evaluation run on the provider, newest first, and the
// way to start another.
import { Link } from "@tanstack/react-router";
import {
  CheckIcon,
  CircleSlashIcon,
  FlaskConicalIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { PublicRepoMark } from "@/components/public-repo";
import { Button } from "@/components/ui/button";
import { DataTable, dataTableColumns, NUM } from "@/components/ui/data-table";
import { timeAgo } from "@/lib/activity";
import { ACTIVE_STATES, getAllEvaluations, type RecentEvaluation } from "@/lib/evaluations";
import { clock } from "@/lib/job-times";
import { providerInfo } from "@/lib/provider-catalog";
import { money } from "@/lib/usage";

/** "25m ago", "yesterday", "12 days ago". */
const ago = (at: number) => {
  const days = Math.floor((Date.now() - at) / 86_400_000);
  return days < 1 ? timeAgo(at) : days === 1 ? "yesterday" : `${days} days ago`;
};

function StateIcon({ state }: { state: RecentEvaluation["state"] }) {
  if (ACTIVE_STATES.includes(state))
    return (
      <LoaderCircleIcon aria-label="Running" className="size-4 shrink-0 animate-spin text-run" />
    );
  if (state === "failed")
    return <TriangleAlertIcon aria-label="Failed" className="size-4 shrink-0 text-destructive" />;
  if (state === "cancelled")
    return (
      <CircleSlashIcon aria-label="Stopped" className="size-4 shrink-0 text-muted-foreground" />
    );
  return <CheckIcon aria-label="Done" className="size-4 shrink-0 text-go" />;
}

/** Against the workflow's runs before the evaluation: "31% less", or null without both. */
function versus(now: number | null, before: number | null) {
  if (now === null || before === null || before === 0) return null;
  const pct = Math.round(((now - before) / before) * 100);
  return pct === 0
    ? "Same as before"
    : `${Math.abs(pct)}% ${pct < 0 ? "less" : "more"} than before`;
}

function Measure({ value, change }: { value: string; change: string | null }) {
  return (
    <span className="grid justify-items-end">
      <span>{value}</span>
      {change && <span className="text-xs text-muted-foreground">{change}</span>}
    </span>
  );
}

const column = dataTableColumns<RecentEvaluation>();
const columns = column.columns([
  column.accessor((e) => e.workflow ?? e.workflowPath, {
    id: "workflow",
    header: "Workflow",
    sortFn: "text",
    cell: ({ row }) => {
      const e = row.original;
      return (
        <span className="flex min-w-0 items-center gap-3">
          <StateIcon state={e.state} />
          <span className="grid min-w-0">
            <Link
              to="/providers/$provider/evaluate"
              params={{ provider: e.provider }}
              search={{ id: e.id }}
              className="truncate font-medium hover:underline"
            >
              {e.workflow ?? e.workflowPath.split("/").pop()}
            </Link>
            <span className="truncate text-xs text-muted-foreground">
              {e.repository}
              <PublicRepoMark repository={e.repository} />
            </span>
          </span>
        </span>
      );
    },
  }),
  column.accessor("vcpus", {
    header: "Size",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ getValue }) => `${getValue()} vCPU`,
  }),
  column.accessor("finished", {
    header: "Runs",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) => `${row.original.finished} of ${row.original.runs}`,
  }),
  column.accessor((e) => e.ms ?? undefined, {
    id: "time",
    header: "Typical run",
    sortFn: "basic",
    meta: NUM,
    cell: ({ row }) =>
      row.original.ms === null ? (
        "—"
      ) : (
        <Measure
          value={clock(row.original.ms)}
          change={versus(row.original.ms, row.original.baselineMs)}
        />
      ),
  }),
  column.accessor((e) => e.usd ?? undefined, {
    id: "cost",
    header: "Cost a run",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) =>
      row.original.usd === null ? (
        "—"
      ) : (
        <Measure
          value={money(row.original.usd)}
          change={versus(row.original.usd, row.original.baselineUsd)}
        />
      ),
  }),
  column.accessor("routedRuns", {
    header: "In CI since",
    sortFn: "basic",
    sortDescFirst: true,
    meta: {
      ...NUM,
      hideOnPhone: true,
      info: "Runs of the workflow on this provider since the evaluation, besides the evaluation's own.",
    },
    cell: ({ row }) =>
      row.original.routedRuns > 0 ? (
        <Link
          to="/performance/workflow"
          search={{ repo: row.original.repositoryId, workflow: row.original.workflow ?? undefined }}
          className="hover:underline"
        >
          {row.original.routedRuns.toLocaleString()} runs
        </Link>
      ) : (
        <span className="text-muted-foreground">—</span>
      ),
  }),
  column.accessor("createdAt", {
    header: "Started",
    sortFn: "basic",
    sortDescFirst: true,
    meta: NUM,
    cell: ({ getValue }) => ago(getValue()),
  }),
]);

export function EvaluationsTab({ provider, canStart }: { provider: string; canStart: boolean }) {
  const { name } = providerInfo(provider);
  const [list, setList] = useState<RecentEvaluation[] | undefined>(undefined);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    getAllEvaluations(provider).then(
      (page) => {
        if (!live) return;
        setList(page.evaluations);
        setMore(page.more);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [provider]);

  function loadMore() {
    const last = list?.at(-1);
    if (!last) return;
    setLoading(true);
    getAllEvaluations(provider, last.createdAt)
      .then((page) => {
        setList((shown) => [...(shown ?? []), ...page.evaluations]);
        setMore(page.more);
      })
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">Evaluations</h2>
        {canStart && (
          <Button asChild size="sm">
            <Link to="/providers/$provider/evaluate" params={{ provider }}>
              <FlaskConicalIcon />
              New evaluation
            </Link>
          </Button>
        )}
      </div>
      {failed && !list ? (
        <p className="text-sm text-destructive">The evaluations couldn't be loaded.</p>
      ) : list === undefined ? null : list.length === 0 ? (
        <p className="rounded-xl border border-dashed bg-card px-4 py-6 text-sm text-muted-foreground">
          No evaluations on {name} yet. An evaluation runs one of your workflows on {name} five
          times and compares it with its recent runs.
        </p>
      ) : (
        <>
          <DataTable
            columns={columns}
            data={list}
            getRowId={(e) => e.id}
            initialSorting={[{ id: "createdAt", desc: true }]}
            rowHeight={57}
          />
          {more && (
            <Button
              variant="outline"
              size="sm"
              className="w-fit justify-self-center"
              disabled={loading}
              onClick={loadMore}
            >
              Show older evaluations
            </Button>
          )}
        </>
      )}
    </div>
  );
}
