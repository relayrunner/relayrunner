import { MAX_ROUTER_NAME_LENGTH, routerNameOf, type RunnerOrder } from "@relayrunner/runner-order";
import { useRouter } from "@tanstack/react-router";
import { PlusIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AppError } from "@relayrunner/errors";
import {
  type RouterConfigOrder,
  removeRouterConfig,
  removeRepoOrder,
  type RepoRunnerOrder,
  saveRunnerOrder,
} from "@/lib/runner-order";

const ALL = "*";
const NEW = "+";
// A router config's value in the menu. Repo names have a slash; config names can't.
const CONFIG = "router:";

/** The order the editor shows: the workspace's, one repo's, or a router config's. */
export type OrderPick = { repo?: string; router?: string };

/**
 * Which order the editor shows: the workspace's, one repo's (#709), or a router config's, which a
 * relay asks for with `router: <name>`. A repo follows the workspace's until its first saved change gives it
 * its own, a full copy that keeps its steps when the workspace's change. One click puts it back.
 * Owners and admins add router configs here, starting from a copy of the workspace's order.
 */
export function RepoOrderScope({
  workspaceId,
  repos,
  ownOrders,
  routerConfigs,
  picked,
  repo,
  config,
  workspaceOrder,
  canManage,
  onPick,
}: {
  workspaceId: string;
  /** Every repo to offer, by name. */
  repos: string[];
  /** The repos with their own order, by name. */
  ownOrders: Set<string>;
  /** The workspace's router configs, by name. */
  routerConfigs: string[];
  /** What's picked, as soon as it's picked; neither for the workspace's. */
  picked: OrderPick;
  /** The picked repo's order once it's loaded. */
  repo: RepoRunnerOrder | null;
  /** The picked router config's order once it's loaded. */
  config: RouterConfigOrder | null;
  /** The workspace's order, which a new router config starts from. */
  workspaceOrder: RunnerOrder;
  /** Owners and admins add and remove router configs. */
  canManage: boolean;
  onPick: (pick: OrderPick) => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  async function act(run: () => Promise<unknown>, failure: string) {
    setBusy(true);
    setFailed(null);
    try {
      await run();
      await router.invalidate();
    } catch {
      setFailed(failure);
    } finally {
      setBusy(false);
    }
  }

  const value = picked.router ? CONFIG + picked.router : (picked.repo ?? ALL);
  function pick(next: string) {
    if (next === NEW) setCreating(true);
    else if (next === ALL) onPick({});
    else if (next.startsWith(CONFIG)) onPick({ router: next.slice(CONFIG.length) });
    else onPick({ repo: next });
    setConfirmRemove(false);
  }

  // What the line says when there's nothing to reset: whose order this is, or which repos have their own.
  let note: string | null = null;
  if (repo) {
    note = repo.canEdit
      ? "Uses the workspace order."
      : "Uses the workspace order. Owners, admins and people who can push to it can change it.";
  } else if (!picked.repo && !picked.router && ownOrders.size > 0) {
    note =
      ownOrders.size === 1
        ? `${[...ownOrders][0]} has its own order.`
        : `${ownOrders.size} repos have their own order.`;
  }

  return (
    <div className="mb-2 flex min-h-8 flex-wrap items-center gap-x-3 gap-y-2 text-sm">
      <Select value={value} onValueChange={pick}>
        <SelectTrigger size="sm" aria-label="Runner order for">
          {/* Just the name: the menu's "Own order" notes stay in the menu. */}
          <SelectValue>
            {picked.router ? `${picked.router} router config` : (picked.repo ?? "All repos")}
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          align="start"
          // Picking "New router config" opens a dialog: keep the closing menu from pulling focus
          // back to the picker, so the dialog's name box keeps it.
          onCloseAutoFocus={(event) => creating && event.preventDefault()}
        >
          <SelectItem value={ALL}>All repos</SelectItem>
          {repos.map((name) => (
            <SelectItem key={name} value={name}>
              {name}
              {ownOrders.has(name) && <span className="text-muted-foreground">Own order</span>}
            </SelectItem>
          ))}
          {(routerConfigs.length > 0 || canManage) && <SelectSeparator />}
          {routerConfigs.length > 0 && (
            <SelectGroup>
              <SelectLabel>Router configs</SelectLabel>
              {routerConfigs.map((name) => (
                <SelectItem key={name} value={CONFIG + name}>
                  {name}
                </SelectItem>
              ))}
            </SelectGroup>
          )}
          {canManage && (
            <SelectItem value={NEW}>
              <PlusIcon aria-hidden />
              New router config
            </SelectItem>
          )}
        </SelectContent>
      </Select>
      {config ? (
        <>
          <span className="text-muted-foreground">
            Jobs whose relay sets <code>router: {config.name}</code> walk this order.
          </span>
          {config.canEdit &&
            (confirmRemove ? (
              <>
                <span className="text-muted-foreground">Relays that ask for it will fail.</span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await removeRouterConfig(workspaceId, config.name);
                      onPick({});
                    }, "Couldn't remove it. Try again.")
                  }
                >
                  Remove {config.name}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setConfirmRemove(false)}>
                  Keep it
                </Button>
              </>
            ) : (
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                onClick={() => setConfirmRemove(true)}
              >
                <Trash2Icon aria-hidden />
                Remove config
              </Button>
            ))}
        </>
      ) : repo?.scope === "repository" ? (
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
              onClick={() =>
                void act(
                  () => removeRepoOrder(workspaceId, repo.repository),
                  "Couldn't reset. Try again.",
                )
              }
            >
              <RotateCcwIcon aria-hidden />
              Reset to workspace order
            </Button>
          )}
        </>
      ) : (
        note && <span className="text-muted-foreground">{note}</span>
      )}
      {failed && <span className="text-destructive">{failed}</span>}
      {creating && (
        <NewOrderDialog
          workspaceId={workspaceId}
          taken={routerConfigs}
          from={workspaceOrder}
          onClose={() => setCreating(false)}
          onCreated={async (name) => {
            setCreating(false);
            await router.invalidate();
            onPick({ router: name });
          }}
        />
      )}
    </div>
  );
}

/** Names a new router config, whose order starts as a copy of the workspace's. */
function NewOrderDialog({
  workspaceId,
  taken,
  from,
  onClose,
  onCreated,
}: {
  workspaceId: string;
  taken: string[];
  from: RunnerOrder;
  onClose: () => void;
  onCreated: (name: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = routerNameOf(text);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!name) {
      setError(
        `Use lowercase letters, digits and hyphens, up to ${MAX_ROUTER_NAME_LENGTH} characters.`,
      );
      return;
    }
    if (taken.includes(name)) {
      setError(`There's already a router config named ${name}.`);
      return;
    }
    setPending(true);
    setError(null);
    try {
      await saveRunnerOrder(workspaceId, { ...from, version: "new" }, { router: name });
      await onCreated(name);
    } catch (caught) {
      setError(
        caught instanceof AppError && caught.code === "RUNNER_ORDER_CHANGED"
          ? `There's already a router config named ${name}.`
          : caught instanceof AppError
            ? caught.message
            : "Couldn't add it. Try again.",
      );
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent>
        <form onSubmit={(event) => void create(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New router config</DialogTitle>
            <DialogDescription>
              Its order starts as a copy of the workspace order. Jobs use it when their relay sets{" "}
              <code className="whitespace-nowrap">router: {name ?? "name"}</code>.
            </DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            aria-label="Name"
            placeholder="lite"
            value={text}
            maxLength={MAX_ROUTER_NAME_LENGTH}
            onChange={(event) => setText(event.target.value)}
          />
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !text.trim()}>
              Add config
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
