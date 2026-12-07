// THROWAWAY design prototype (verified vs community providers). `?proto=a|b|c|d` picks a
// direction; `&open=1` forces its popover or dialog open for screenshots. Sample data only.
import { BadgeCheckIcon, ArrowUpRightIcon, UsersIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ProviderMark } from "@/components/providers";
import { providerInfo } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";

export type Proto = "a" | "b" | "c" | "d" | "e" | null;
const params = () =>
  typeof window === "undefined"
    ? new URLSearchParams()
    : new URLSearchParams(window.location.search);
export const proto = (): Proto => {
  const p = params().get("proto");
  return p === "a" || p === "b" || p === "c" || p === "d" || p === "e" ? p : null;
};
export const protoOpen = () => params().get("open") === "1";
export const protoShow = () => params().get("show");

const VERIFIED = new Set([
  "github",
  "blacksmith",
  "depot",
  "namespace",
  "warpbuild",
  "ubicloud",
  "runs-on",
  "boat",
  "luxor",
]);
export const isVerified = (id: string) => VERIFIED.has(id);

type Facts = {
  company: string;
  since: string;
  soc2: string;
  zdr: string;
  policies: boolean;
};
const FACTS: Record<string, Facts> = {
  blacksmith: {
    company: "Blacksmith Software, Inc.",
    since: "Jan 2023",
    soc2: "Type 2",
    zdr: "Yes",
    policies: true,
  },
  depot: {
    company: "Depot Technologies, Inc.",
    since: "Jun 2022",
    soc2: "Type 2",
    zdr: "Yes",
    policies: true,
  },
};
export const factsOf = (id: string): Facts =>
  FACTS[id] ??
  (isVerified(id)
    ? {
        company: `${providerInfo(id).name}, Inc.`,
        since: "Mar 2022",
        soc2: "Type 2",
        zdr: "Yes",
        policies: true,
      }
    : {
        company: `${providerInfo(id).name} (independent)`,
        since: "Aug 2026",
        soc2: "",
        zdr: "",
        policies: true,
      });

/** A: the seal beside a verified name. */
export function Seal({ className }: { className?: string }) {
  return (
    <BadgeCheckIcon
      aria-label="Verified"
      className={cn("size-4 shrink-0 fill-sky-500 text-background", className)}
    />
  );
}

/** C / D: the plain Community tag. */
export function CommunityTag({ className }: { className?: string }) {
  return (
    <Badge variant="idle" className={cn("px-1.5 py-0 text-[11px] font-normal", className)}>
      Community
    </Badge>
  );
}

export function VerifiedPill({ className }: { className?: string }) {
  return (
    <Badge variant="outline" className={cn("gap-1 py-0 pl-1 text-[11px]", className)}>
      <BadgeCheckIcon className="!size-3.5 fill-sky-500 text-background" />
      Verified
    </Badge>
  );
}

function FactRows({ id }: { id: string }) {
  const f = factsOf(id);
  const rows: [string, ReactNode][] = [
    ["Company", f.company],
    ["Operating since", f.since],
    ["SOC 2", f.soc2],
    ["Zero data retention", f.zdr],
    [
      "Policies",
      f.policies ? (
        <span className="flex gap-2">
          <a className="underline underline-offset-2">Privacy</a>
          <a className="underline underline-offset-2">Terms</a>
          <a className="underline underline-offset-2">Data</a>
        </span>
      ) : (
        "Not provided"
      ),
    ],
  ].filter(([, v]) => v !== "") as [string, ReactNode][];
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className={cn(v === "Not provided" && "text-muted-foreground")}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A: the detail header's Verified pill, with what was checked on hover. */
export function VerifiedHover({ id }: { id: string }) {
  return (
    <HoverCard open={protoOpen() || undefined}>
      <HoverCardTrigger asChild>
        <span className="cursor-default">
          <VerifiedPill />
        </span>
      </HoverCardTrigger>
      <HoverCardContent className="w-96" align="start">
        <div className="grid gap-3">
          <div className="flex items-center gap-2 font-medium">
            <Seal />
            Verified by RelayRunner
          </div>
          <FactRows id={id} />
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

/** C: the facts sheet before leaving for a community provider's GitHub App. */
export function CommunityConnectDialog({
  id,
  open,
  onOpenChange,
  url,
}: {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  url?: string;
}) {
  const name = providerInfo(id).name;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <ProviderMark provider={id} className="size-9 rounded-lg" />
            <div className="grid gap-1">
              <DialogTitle>Connect {name}</DialogTitle>
              <CommunityTag />
            </div>
          </div>
        </DialogHeader>
        <div className="rounded-lg border bg-card p-4">
          <FactRows id={id} />
        </div>
        <ul className="grid gap-1.5 text-sm text-muted-foreground">
          <li className="flex gap-2">
            <UsersIcon className="mt-0.5 size-4 shrink-0" />
            Your jobs, code and secrets run on {name}'s machines.
          </li>
        </ul>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button asChild>
            <a href={url} target="_blank" rel="noreferrer">
              Continue to {name}
              <ArrowUpRightIcon />
            </a>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** E: the provider page's Community pill, with what the provider told us on hover. */
export function CommunityHover({ id }: { id: string }) {
  return (
    <HoverCard open={protoOpen() || undefined}>
      <HoverCardTrigger asChild>
        <span className="cursor-default">
          <CommunityTag className="py-0.5 text-xs" />
        </span>
      </HoverCardTrigger>
      <HoverCardContent className="w-96" align="start">
        <div className="grid gap-3">
          <div className="font-medium">Community runner cloud</div>
          <FactRows id={id} />
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

/** E: a list's seal, with what was checked on hover. */
export function SealHover({ id }: { id: string }) {
  return (
    <HoverCard open={(protoOpen() && id === "blacksmith") || undefined}>
      <HoverCardTrigger asChild>
        <span className="inline-flex cursor-default">
          <Seal />
        </span>
      </HoverCardTrigger>
      <HoverCardContent className="w-96" align="start">
        <div className="grid gap-3">
          <div className="flex items-center gap-2 font-medium">
            <Seal />
            Verified by RelayRunner
          </div>
          <FactRows id={id} />
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}
