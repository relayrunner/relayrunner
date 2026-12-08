import { useRouter } from "@tanstack/react-router";
import { RotateCcwIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { removeRepoOrder, type RepoRunnerOrder } from "@/lib/runner-order";

const ALL = "*";

/**
 * Which order the editor shows: the workspace's, or one repo's (#709). A repo follows the
 * workspace's until its first saved change gives it its own, a full copy that keeps its steps when
 * the workspace's change. One click puts it back.
 */
export function RepoOrderScope({
  workspaceId,
  repos,
  ownOrders,
  picked,
  repo,
  onPick,
}: {
  workspaceId: string;
  /** Every repo to offer, by name. */
  repos: string[];
  /** The repos with their own order, by name. */
  ownOrders: Set<string>;
  /** The repo picked, by name, as soon as it's picked; none for the workspace's. */
  picked: string | undefined;
  /** The picked repo's order once it's loaded. */
  repo: RepoRunnerOrder | null;
  onPick: (repository: string | undefined) => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function reset(repository: string) {
    setBusy(true);
    setFailed(false);
    try {
      await removeRepoOrder(workspaceId, repository);
      await router.invalidate();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  // What the line says when there's nothing to reset: whose order this is, or which repos have their own.
  let note: string | null = null;
  if (repo) {
    note = repo.canEdit
      ? "Uses the workspace order."
      : "Uses the workspace order. Owners, admins and people who can push to it can change it.";
  } else if (!picked && ownOrders.size > 0) {
    note =
      ownOrders.size === 1
        ? `${[...ownOrders][0]} has its own order.`
        : `${ownOrders.size} repos have their own order.`;
  }

  return (
    <div className="mb-2 flex min-h-8 flex-wrap items-center gap-x-3 gap-y-2 text-sm">
      <Select
        value={picked ?? ALL}
        onValueChange={(value) => onPick(value === ALL ? undefined : value)}
      >
        <SelectTrigger size="sm" aria-label="Runner order for">
          {/* Just the name: the menu's "Own order" notes stay in the menu. */}
          <SelectValue>{picked ?? "All repos"}</SelectValue>
        </SelectTrigger>
        <SelectContent align="start">
          <SelectItem value={ALL}>All repos</SelectItem>
          {repos.map((name) => (
            <SelectItem key={name} value={name}>
              {name}
              {ownOrders.has(name) && <span className="text-muted-foreground">Own order</span>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {repo?.scope === "repository" ? (
        <>
          <span className="text-muted-foreground">
            Its own order. Caps still count across the workspace.
          </span>
          {repo.canEdit && (
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              disabled={busy}
              onClick={() => void reset(repo.repository)}
            >
              <RotateCcwIcon aria-hidden />
              Reset to workspace order
            </Button>
          )}
        </>
      ) : (
        note && <span className="text-muted-foreground">{note}</span>
      )}
      {failed && <span className="text-destructive">Couldn't reset. Try again.</span>}
    </div>
  );
}
