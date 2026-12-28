import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { grantCredit } from "@/lib/admin-workspace";
import { errorText } from "@/lib/api";

/** The most one grant can add, as the API's grant_credit action allows. */
const MAX_USD = 500;

/**
 * An operator's grant of balance credit, in two steps like the ops MCP server's grant_credit: Review
 * shows the API's preview, and Grant applies exactly that preview.
 */
export function GrantCreditDialog({
  workspaceId,
  open,
  onOpenChange,
  onGranted,
}: {
  workspaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onGranted: () => void;
}) {
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<{ text: string; confirm: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const usd = Number(amount);
  const valid =
    amount.trim() !== "" &&
    usd > 0 &&
    usd <= MAX_USD &&
    Math.abs(usd * 100 - Math.round(usd * 100)) < 1e-6 &&
    reason.trim() !== "";

  function change(next: boolean) {
    if (pending) return;
    if (!next) {
      setAmount("");
      setReason("");
      setPreview(null);
      setError(null);
    }
    onOpenChange(next);
  }

  async function send(confirm?: string) {
    if (pending || !valid) return;
    setPending(true);
    setError(null);
    try {
      const answer = await grantCredit(workspaceId, {
        amountUsd: usd,
        reason: reason.trim(),
        confirm,
      });
      setPending(false);
      if ("preview" in answer) {
        setPreview({ text: answer.preview, confirm: answer.confirm });
      } else {
        onGranted();
        change(false);
      }
    } catch (e) {
      setError(errorText(e));
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Grant credit</DialogTitle>
          <DialogDescription>
            Adds to the workspace's balance without charging anyone. Its Balance page shows it as
            credit from RelayRunner.
          </DialogDescription>
        </DialogHeader>
        <form
          id="grant-credit-form"
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void send(preview?.confirm);
          }}
        >
          {preview ? (
            <p className="rounded-lg border bg-muted/40 px-3 py-3 text-sm">{preview.text}</p>
          ) : (
            <>
              <Field label="Amount (USD)" hint={`Up to $${MAX_USD}, in whole cents.`}>
                <Input
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  max={MAX_USD}
                  step="0.01"
                  placeholder="25.00"
                  value={amount}
                  disabled={pending}
                  autoFocus
                  onChange={(e) => setAmount(e.target.value)}
                />
              </Field>
              <Field label="Reason" hint="Kept in the ops audit log.">
                <Textarea
                  rows={2}
                  maxLength={500}
                  placeholder="Fund the synthetic workload"
                  value={reason}
                  disabled={pending}
                  onChange={(e) => setReason(e.target.value)}
                />
              </Field>
            </>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </form>
        <DialogFooter>
          {preview ? (
            <Button
              variant="outline"
              disabled={pending}
              onClick={() => {
                setPreview(null);
                setError(null);
              }}
            >
              Back
            </Button>
          ) : (
            <Button variant="outline" disabled={pending} onClick={() => change(false)}>
              Cancel
            </Button>
          )}
          <Button type="submit" form="grant-credit-form" disabled={pending || !valid}>
            {preview ? `Grant $${usd.toFixed(2)}` : "Review"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
