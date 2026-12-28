// Opens another workspace's Overview, for an operator helping that workspace with a support
// question. Only operators see it, and the API checks the role and Cloudflare Access too.
import { useQuery } from "@tanstack/react-query";
import { CheckIcon, ChevronDownIcon, SearchIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { WorkspaceMark } from "@/components/workspace-menu";
import { listWorkspaces } from "@/lib/admin";
import { cn } from "@/lib/utils";

type Workspace = { id: string; name: string; logo?: string | null };

export function OverviewWorkspacePicker({
  own,
  value,
  onChange,
}: {
  /** The signed-in workspace, which the page shows without a pick. */
  own: Workspace;
  /** The picked workspace's id, or undefined for `own`. */
  value: string | undefined;
  onChange: (id: string | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const list = useQuery({
    queryKey: ["admin", "workspaces"],
    queryFn: listWorkspaces,
    staleTime: 5 * 60_000,
  });
  const others = useMemo(
    () => (list.data?.workspaces ?? []).filter((w) => w.id !== own.id),
    [list.data, own.id],
  );
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return others;
    return others.filter(
      (w) => w.name.toLowerCase().includes(needle) || w.slug.toLowerCase().includes(needle),
    );
  }, [others, search]);
  const picked: Workspace =
    (value && others.find((w) => w.id === value)) ||
    (value ? { id: value, name: list.isPending ? "Loading…" : "Unknown workspace" } : own);

  const choose = (id: string | undefined) => {
    setOpen(false);
    setSearch("");
    if (id !== value) onChange(id);
  };
  const item = (workspace: Workspace, id: string | undefined, note?: string) => (
    <button
      key={workspace.id}
      type="button"
      role="option"
      aria-selected={value === id}
      onClick={() => choose(id)}
      className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted"
    >
      <WorkspaceMark name={workspace.name} logo={workspace.logo} className="size-5 text-[11px]" />
      <span className="flex-1 truncate">{workspace.name}</span>
      {note && <span className="text-xs text-muted-foreground">{note}</span>}
      {value === id && <CheckIcon aria-hidden className="size-3.5" />}
    </button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          aria-label={`Workspace: ${picked.name}`}
          className={cn("max-w-60", value && "border-primary/50")}
        >
          <WorkspaceMark name={picked.name} logo={picked.logo} className="size-4 text-[10px]" />
          <span className="truncate">{picked.name}</span>
          <ChevronDownIcon aria-hidden className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-1">
        <div className="relative p-1">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search workspaces"
            aria-label="Search workspaces"
            className="h-8 pl-8"
            autoFocus
          />
        </div>
        <div role="listbox" aria-label="Workspaces" className="max-h-80 overflow-y-auto">
          {!search.trim() && item(own, undefined, "Yours")}
          {list.isPending && <p className="px-2 py-1.5 text-sm text-muted-foreground">Loading…</p>}
          {list.isError && (
            <p className="px-2 py-1.5 text-sm text-destructive">
              The workspace list didn't load.{" "}
              <button type="button" className="underline" onClick={() => void list.refetch()}>
                Try again
              </button>
            </p>
          )}
          {shown.map((workspace) => item(workspace, workspace.id))}
          {list.isSuccess && search.trim() && shown.length === 0 && (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">No workspace matches.</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
