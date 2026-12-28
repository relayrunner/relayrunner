import { useState } from "react";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/utils";

type Notice = { ok: boolean; text: string } | null;

/** Runs one change to a chat at a time and keeps what it said. */
export function useAction() {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  async function run(action: () => Promise<Notice>) {
    setPending(true);
    setNotice(null);
    try {
      setNotice(await action());
    } catch (caught) {
      setNotice({ ok: false, text: errorText(caught) });
    } finally {
      setPending(false);
    }
  }
  return { pending, notice, run };
}

export function NoticeText({ notice }: { notice: Notice }) {
  if (!notice) return null;
  return (
    <p role="status" className={cn("text-sm", notice.ok ? "text-go" : "text-destructive")}>
      {notice.text}
    </p>
  );
}
