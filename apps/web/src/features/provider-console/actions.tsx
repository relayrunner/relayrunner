import { useState } from "react";
import { errorText } from "@/lib/api";
import type { ProviderAccount } from "@/lib/provider-account";

export type Notice = { ok: boolean; text: string } | null;

/** Runs a change to the provider account, showing what went wrong if it fails. */
export function useAccountAction(onChange: (account: ProviderAccount) => void) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  async function run(
    action: () => Promise<ProviderAccount>,
    done: (next: ProviderAccount) => Notice,
  ) {
    setPending(true);
    setNotice(null);
    try {
      const next = await action();
      onChange(next);
      setNotice(done(next));
    } catch (caught) {
      setNotice({ ok: false, text: errorText(caught) });
    } finally {
      setPending(false);
    }
  }
  return { pending, notice, run };
}

export function NoticeLine({ notice }: { notice: Notice }) {
  if (!notice) return null;
  return (
    <p role="status" className={notice.ok ? "text-muted-foreground" : "text-destructive"}>
      {notice.text}
    </p>
  );
}
