import { CreditCardIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { errorText } from "@/lib/api";
import { type AutoTopUp, removeSavedCard, saveAutoTopUp, startSaveCard } from "@/lib/balance";
import { formatDate } from "@/lib/time-zone";

const BRANDS: Record<string, string> = {
  amex: "American Express",
  diners: "Diners Club",
  discover: "Discover",
  jcb: "JCB",
  mastercard: "Mastercard",
  unionpay: "UnionPay",
  visa: "Visa",
};

const usd = (value: number) =>
  value.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

/**
 * Auto top-up on Settings › Balance: the saved card, and the threshold and amount a refill uses.
 * `saving` is true while the page checks a card just saved through Checkout.
 */
export function AutoTopUpCard({
  autoTopUp: loaded,
  min,
  max,
  saving,
}: {
  autoTopUp: AutoTopUp;
  min: number;
  max: number;
  saving: boolean;
}) {
  const [saved, setSaved] = useState(loaded);
  const [enabled, setEnabled] = useState(loaded.enabled);
  const [threshold, setThreshold] = useState(String(loaded.thresholdUsd));
  const [amount, setAmount] = useState(String(loaded.amountUsd));
  const [pending, setPending] = useState<"save" | "card" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prevLoaded, setPrevLoaded] = useState(loaded);
  // A fresh load (after saving a card) replaces what's shown.
  if (loaded !== prevLoaded) {
    setPrevLoaded(loaded);
    setSaved(loaded);
    setEnabled(loaded.enabled);
    setThreshold(String(loaded.thresholdUsd));
    setAmount(String(loaded.amountUsd));
  }

  const dirty =
    enabled !== saved.enabled ||
    Number(threshold) !== saved.thresholdUsd ||
    Number(amount) !== saved.amountUsd;

  async function run(kind: "save" | "card" | "remove", action: () => Promise<void>) {
    setPending(kind);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setPending(null);
    }
  }

  const save = (event: FormEvent) => {
    event.preventDefault();
    void run("save", async () => {
      const next = await saveAutoTopUp({
        enabled,
        thresholdUsd: Number(threshold),
        amountUsd: Number(amount),
      });
      setSaved(next);
      setEnabled(next.enabled);
    });
  };
  const saveCard = () =>
    run("card", async () => {
      const { url } = await startSaveCard();
      window.location.assign(url);
      // Stays pending while the browser leaves for Stripe.
      await new Promise(() => undefined);
    });
  const remove = () =>
    run("remove", async () => {
      const next = await removeSavedCard();
      setSaved(next);
      setEnabled(false);
    });

  const card = saved.card;
  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Auto top-up</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-4 px-4 text-sm">
        {saved.failure && !saved.enabled && (
          <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2">
            <span className="font-medium">
              Auto top-up turned off on {formatDate(saved.failure.at)}.
            </span>{" "}
            {saved.failure.kind === "action_required"
              ? "Your bank asked you to confirm the payment. Add funds once to confirm the card, then turn auto top-up back on."
              : `${saved.failure.message} Save another card, or fix this one with your bank, then turn auto top-up back on.`}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          {card ? (
            <span className="flex items-center gap-2">
              <CreditCardIcon aria-hidden className="size-4 text-muted-foreground" />
              <span>
                {BRANDS[card.brand] ?? "Card"} ending {card.last4}
                <span className="text-muted-foreground">
                  {` · expires ${String(card.expMonth).padStart(2, "0")}/${String(card.expYear).slice(-2)}`}
                </span>
              </span>
            </span>
          ) : (
            <span className="text-muted-foreground">
              {saving ? "Checking the card you saved…" : "No card saved."}
            </span>
          )}
          <div className="flex gap-2">
            {card && (
              <Button
                variant="ghost"
                size="sm"
                disabled={pending !== null}
                onClick={() => void remove()}
              >
                Remove
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={pending !== null || saving}
              onClick={() => void saveCard()}
            >
              {card ? "Replace card" : "Save a card"}
            </Button>
          </div>
        </div>

        <form onSubmit={save} className="grid gap-3 border-t pt-4">
          <label className="flex cursor-pointer items-center gap-3">
            <input
              type="checkbox"
              className="size-4 accent-[var(--color-go)]"
              checked={enabled}
              disabled={!card || pending !== null}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            <span className="font-medium">Top up automatically</span>
          </label>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-2 text-muted-foreground">
            <span>Add</span>
            <DollarInput
              label="Top-up amount in US dollars"
              value={amount}
              onChange={setAmount}
              min={min}
              max={max}
            />
            <span>when the available balance falls below</span>
            <DollarInput
              label="Threshold in US dollars"
              value={threshold}
              onChange={setThreshold}
              min={0}
              max={saved.maxThresholdUsd}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground tabular-nums">
              {`${usd(saved.monthUsd)} of ${usd(saved.monthMaxUsd)} topped up automatically this month`}
            </span>
            <Button type="submit" size="sm" disabled={!dirty || pending !== null}>
              Save
            </Button>
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
        </form>
      </CardContent>
    </Card>
  );
}

function DollarInput({
  label,
  value,
  onChange,
  min,
  max,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  min: number;
  max: number;
}) {
  return (
    <label className="flex items-center gap-1">
      <span className="sr-only">{label}</span>$
      <Input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        required
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 w-20 tabular-nums text-foreground"
      />
    </label>
  );
}
