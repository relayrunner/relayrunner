import { Trash2Icon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { errorText } from "@/lib/api";
import { deleteWorkspace } from "@/lib/session";

type Workspace = { id: string; name: string };

/** Settings › General: deletes the workspace after its owner types its name. */
export function DeleteWorkspaceCard({ workspace }: { workspace: Workspace }) {
  const [open, setOpen] = useState(false);
  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Delete workspace</CardTitle>
        <CardDescription>
          Deletes this workspace's settings and history for everyone in it, and uninstalls the
          GitHub App.
        </CardDescription>
        <CardAction>
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
            <Trash2Icon />
            Delete workspace
          </Button>
        </CardAction>
      </CardHeader>
      {open && <DeleteWorkspaceDialog workspace={workspace} onClose={() => setOpen(false)} />}
    </Card>
  );
}

function DeleteWorkspaceDialog({
  workspace,
  onClose,
}: {
  workspace: Workspace;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = typed.trim().toLowerCase() === workspace.name.toLowerCase();

  async function confirm() {
    if (pending || !ready) return;
    setPending(true);
    setError(null);
    try {
      await deleteWorkspace(workspace.id);
      // A full load, so nothing on the page still reads the workspace that's gone.
      window.location.assign("/");
    } catch (caught) {
      setError(errorText(caught));
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">Delete {workspace.name}?</DialogTitle>
          <DialogDescription>You can't undo this.</DialogDescription>
        </DialogHeader>
        <form
          id="delete-workspace-form"
          className="grid gap-4 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            void confirm();
          }}
        >
          <ul className="grid list-disc gap-2 pl-5 text-muted-foreground">
            <li>Everyone in the workspace loses access to its settings, activity and history.</li>
            <li>
              The GitHub App is uninstalled. Jobs in its repos that use RelayRunner stop being
              routed.
            </li>
            <li>Members keep their own accounts and runners.</li>
          </ul>
          <label className="grid gap-1.5">
            <span className="wrap-anywhere">
              Type <span className="font-mono font-medium">{workspace.name}</span> to confirm
            </span>
            <Input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              disabled={pending}
            />
          </label>
        </form>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="delete-workspace-form"
            variant="destructive"
            disabled={pending || !ready}
          >
            {pending ? "Deleting…" : "Delete workspace"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
