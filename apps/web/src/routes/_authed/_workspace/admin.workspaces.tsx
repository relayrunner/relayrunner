import { createFileRoute, Link } from "@tanstack/react-router";
import { EllipsisIcon, SearchIcon, Trash2Icon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AdminDeleteDialog } from "@/components/admin-delete-dialog";
import { Count } from "@/components/count";
import { PageHeader } from "@/components/page-header";
import { OptionPicker } from "@/components/range-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createCellContext, DataTable, dataTableColumns, NUM } from "@/components/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { timeAgo } from "@/lib/activity";
import { setupSteps, type SetupStep } from "@/lib/admin-setup";
import { cn } from "@/lib/utils";
import { WorkspaceMark } from "@/components/workspace-menu";
import {
  deleteWorkspace,
  deletedNotice,
  listRoutedJobs,
  listWorkspaces,
  type AdminWorkspace,
  type RoutedJobs,
} from "@/lib/admin";
import type { WorkspaceRange } from "@/lib/admin-workspace";
import { ROLE_LABELS, type Role } from "@/lib/roles";
import { formatTime } from "@/lib/time-zone";

// Operator admin, behind Cloudflare Access and an operator session (apps/api/src/routes/admin.ts).
export const Route = createFileRoute("/_authed/_workspace/admin/workspaces")({
  loader: () => listWorkspaces(),
  component: WorkspacesPage,
});

function WorkspacesPage() {
  const [workspaces, setWorkspaces] = useState(Route.useLoaderData().workspaces);
  const [deleting, setDeleting] = useState<AdminWorkspace | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showInternal, setShowInternal] = useState(false);
  const [query, setQuery] = useState("");
  const internalCount = workspaces.filter((w) => w.internal).length;
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return workspaces.filter(
      (w) =>
        (showInternal || !w.internal) &&
        (!needle || w.name.toLowerCase().includes(needle) || w.slug.toLowerCase().includes(needle)),
    );
  }, [workspaces, showInternal, query]);

  const [range, setRange] = useState<WorkspaceRange>("7d");
  const [routed, setRouted] = useState<Record<string, RoutedJobs> | null>(null);
  useEffect(() => {
    let live = true;
    listRoutedJobs(range).then(
      (next) => live && setRouted(next.workspaces),
      () => live && setRouted(null),
    );
    return () => {
      live = false;
    };
  }, [range]);
  const rows = useMemo(
    () =>
      shown.map((w): WorkspaceRow => ({ ...w, routed: routed ? (routed[w.id] ?? NONE) : null })),
    [shown, routed],
  );

  function startDelete(target: AdminWorkspace) {
    setNotice(null);
    setDeleting(target);
  }

  async function remove(target: AdminWorkspace, uninstallGitHubApp: boolean) {
    const { workspace } = await deleteWorkspace(target.id, uninstallGitHubApp);
    setWorkspaces((all) => all.filter((w) => w.id !== target.id));
    setNotice(deletedNotice(workspace));
  }

  return (
    <section className="grid gap-6">
      <PageHeader title="Workspaces">
        Every workspace, newest first, with its members, connected GitHub accounts, and how far it
        got with setup. A setup step shows amber when it hasn't happened a day after the one before
        it. Routed counts the relay jobs the Router picked a runner for in the range. Delete is for
        repeating sign-up and onboarding tests.
      </PageHeader>

      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-sm text-muted-foreground">
        <label className="relative w-full sm:w-64">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search workspaces by name"
            aria-label="Search workspaces by name"
            className="pl-8"
          />
        </label>
        {internalCount > 0 && (
          <label className="flex w-fit cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              className="size-4 accent-[var(--color-go)]"
              checked={showInternal}
              onChange={(event) => setShowInternal(event.target.checked)}
            />
            Show our own workspaces ({internalCount}), where every member is an operator
          </label>
        )}
        <div className="ml-auto flex items-center gap-2">
          Routed in
          <OptionPicker
            label="Routed range"
            options={RANGE_OPTIONS}
            value={range}
            onChange={setRange}
          />
        </div>
      </div>

      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}

      <WorkspaceActions value={{ startDelete }}>
        <TooltipProvider delayDuration={150}>
          <DataTable
            columns={columns}
            data={rows}
            getRowId={(w) => w.id}
            initialSorting={[{ id: "createdAt", desc: true }]}
            empty={query.trim() ? `No workspaces match “${query.trim()}”.` : "No workspaces yet."}
          />
        </TooltipProvider>
      </WorkspaceActions>

      <AdminDeleteDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "workspace"}?`}
        confirmText={deleting?.slug ?? ""}
        githubAccounts={deleting?.githubAccounts ?? []}
        onConfirm={(uninstall) => remove(deleting!, uninstall)}
      >
        <p>
          Removes the workspace with its members, machines, runner order and activity. Machines
          still connected are disconnected. Members' accounts stay.
        </p>
      </AdminDeleteDialog>
    </section>
  );
}

const [WorkspaceActions, useWorkspaceActions] = createCellContext<{
  startDelete: (target: AdminWorkspace) => void;
}>("Workspaces");

const TOP = { className: "py-3 align-top" };

/** A workspace with its relay jobs in the picked range: null while they load. */
type WorkspaceRow = AdminWorkspace & { routed: RoutedJobs | null };

const NONE: RoutedJobs = { routed: 0, machine: 0, notRouted: 0 };

const RANGE_OPTIONS = [
  { value: "24h" as const, label: "24h" },
  { value: "7d" as const, label: "7d" },
  { value: "30d" as const, label: "30d" },
];

const ROUTED_CELL = { ...NUM, className: `${NUM.className} py-3 align-top` };

const column = dataTableColumns<WorkspaceRow>();
const columns = column.columns([
  column.accessor("name", {
    header: "Workspace",
    sortFn: "text",
    meta: TOP,
    cell: ({ row }) => (
      <div className="flex items-start gap-2.5">
        <WorkspaceMark
          name={row.original.name}
          logo={row.original.logo}
          className="mt-0.5 size-6 text-xs"
        />
        <div className="min-w-0">
          <Link
            to="/admin/workspaces/$workspaceId"
            params={{ workspaceId: row.original.id }}
            className="font-medium hover:underline"
          >
            {row.original.name}
          </Link>
          <div className="font-mono text-xs text-muted-foreground">{row.original.slug}</div>
        </div>
      </div>
    ),
  }),
  column.accessor((w) => w.githubAccounts.join(", "), {
    id: "github",
    header: "GitHub",
    sortFn: "text",
    meta: TOP,
    cell: ({ getValue }) => getValue() || "—",
  }),
  column.accessor((w) => w.members.length, {
    id: "members",
    header: "Members",
    sortFn: "basic",
    sortDescFirst: true,
    meta: TOP,
    cell: ({ row }) => (
      <ul className="grid gap-1">
        {row.original.members.map((member) => (
          <li key={member.userId} className="flex flex-wrap items-center gap-1.5">
            <span title={member.email}>{member.name}</span>
            <Badge variant="idle">{ROLE_LABELS[member.role as Role] ?? member.role}</Badge>
          </li>
        ))}
      </ul>
    ),
  }),
  column.accessor((w) => setupSteps(w.setup).filter((step) => step.at).length, {
    id: "setup",
    header: "Setup",
    sortFn: "basic",
    sortDescFirst: true,
    meta: TOP,
    cell: ({ row }) => <SetupDots steps={setupSteps(row.original.setup)} />,
  }),
  column.accessor((w) => w.routed?.routed ?? -1, {
    id: "routed",
    header: "Routed",
    sortFn: "basic",
    sortDescFirst: true,
    meta: ROUTED_CELL,
    cell: ({ row }) => <RoutedCount jobs={row.original.routed} />,
  }),
  column.accessor((w) => (w.routed?.routed ? w.routed.machine / w.routed.routed : -1), {
    id: "onMachine",
    header: "On machine",
    sortFn: "basic",
    sortDescFirst: true,
    meta: ROUTED_CELL,
    cell: ({ row }) => {
      const jobs = row.original.routed;
      if (!jobs?.routed) return <span className="text-muted-foreground">—</span>;
      return (
        <span title={`${jobs.machine} of ${jobs.routed} routed jobs ran on a machine`}>
          {Math.round((jobs.machine / jobs.routed) * 100)}%
        </span>
      );
    },
  }),
  column.accessor("createdAt", {
    header: "Created",
    sortFn: "text",
    sortDescFirst: true,
    meta: { className: "py-3 align-top whitespace-nowrap" },
    cell: ({ getValue }) => <span title={getValue()}>{timeAgo(getValue(), Date.now())}</span>,
  }),
  column.display({
    id: "actions",
    header: () => <span className="sr-only">Actions</span>,
    meta: { className: "px-2 py-2 text-right align-top" },
    cell: ({ row }) => <MoreActions workspace={row.original} />,
  }),
]);

function MoreActions({ workspace }: { workspace: AdminWorkspace }) {
  const { startDelete } = useWorkspaceActions();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={`More actions for ${workspace.name}`}>
          <EllipsisIcon aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem variant="destructive" onSelect={() => startDelete(workspace)}>
          <Trash2Icon aria-hidden />
          Delete…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Routed jobs, with the ones that found no runner noted on hover. */
function RoutedCount({ jobs }: { jobs: RoutedJobs | null }) {
  if (!jobs) return <span className="text-muted-foreground">…</span>;
  if (!jobs.routed && !jobs.notRouted) return <span className="text-muted-foreground">0</span>;
  return (
    <span className="inline-flex items-baseline gap-1.5">
      <Count value={jobs.routed} />
      {jobs.notRouted > 0 && (
        <span
          className="text-xs text-destructive"
          title={`${jobs.notRouted} more ${jobs.notRouted === 1 ? "job" : "jobs"} found no runner`}
        >
          +{jobs.notRouted} not routed
        </span>
      )}
    </span>
  );
}

const dateTime = (at: string | number) =>
  formatTime(at, { dateStyle: "medium", timeStyle: "short" });

/** One dot per setup step: filled when done, amber when stuck, hollow while waiting. */
function SetupDots({ steps }: { steps: SetupStep[] }) {
  return (
    <ul className="flex items-center gap-1.5 pt-1" aria-label="Setup">
      {steps.map((step) => (
        <li key={step.label} className="flex">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={`${step.label}: ${stepStatus(step)}`}
                className="flex size-4 cursor-default items-center justify-center rounded-full outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                <span
                  aria-hidden
                  className={cn(
                    "size-2.5 rounded-full border",
                    step.at
                      ? "border-go bg-go"
                      : step.stuck
                        ? "border-run bg-run"
                        : "border-muted-foreground/50",
                  )}
                />
              </button>
            </TooltipTrigger>
            <TooltipContent>
              <div className="font-medium">{step.label}</div>
              <div>{stepStatus(step)}</div>
            </TooltipContent>
          </Tooltip>
        </li>
      ))}
    </ul>
  );
}

function stepStatus(step: SetupStep) {
  if (step.at) return dateTime(step.at);
  if (!step.waitingSince) return "Not yet";
  const hours = Math.floor((Date.now() - new Date(step.waitingSince).getTime()) / 3_600_000);
  const waited = hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
  return `Not yet, ${waited} since the step before`;
}
