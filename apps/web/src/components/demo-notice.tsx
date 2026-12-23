import { ArrowRightIcon } from "lucide-react";
import { track } from "@/lib/analytics";
import { SIGN_UP_URL } from "@/lib/demo";

/** Says the demo is one, over every page, with the way to a real workspace. */
export function DemoNotice() {
  return (
    <div
      role="note"
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-b bg-raised px-4 py-2.5 text-sm sm:px-8"
    >
      <p className="text-muted-foreground">
        You're looking at a demo workspace with made-up data. Changes you make here aren't saved.
      </p>
      <a
        href={SIGN_UP_URL}
        onClick={() => track("demo_sign_up_clicked")}
        className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
      >
        Set up your workspace
        <ArrowRightIcon aria-hidden className="size-3.5" />
      </a>
    </div>
  );
}
