import {
  ENTERPRISE_QUOTA_MINUTES,
  ENTERPRISE_TRIAL_QUOTA_MINUTES,
  type IncludedMinutesSetting,
  MAX_INCLUDED_MINUTES,
} from "@relayrunner/api-types";
import { type FormEvent, useState } from "react";
import { planName } from "@/components/actions-minutes";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { type AccountUsage, type ActionsUsage, getActionsUsage } from "@/lib/actions-usage";
import { errorText } from "@/lib/api";
import { setEnterpriseTrial, setIncludedMinutes } from "@/lib/included-minutes";
import { shortDate } from "@/lib/time-zone";
import { exact } from "@/lib/utils";

// How many Actions minutes the GitHub account's plan includes, under what it used on
// Settings > GitHub. GitHub's API doesn't say, so we go by the plan, and an owner or admin corrects
// it when that's wrong.

/** `onChange` gets the minutes read again after a change. */
export function IncludedMinutesSettings({
  workspaceId,
  usage,
  canEdit,
  onChange,
}: {
  workspaceId: string;
  usage: AccountUsage;
  canEdit: boolean;
  onChange: (usage: ActionsUsage) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setting = usage.includedMinutes;
  if (!setting && !usage.enterprise) return null;
  /** Whether it saved. */
  const save = async (write: () => Promise<unknown>) => {
    setSaving(true);
    setError(null);
    try {
      await write();
      onChange(await getActionsUsage());
      return true;
    } catch (caught) {
      setError(errorText(caught));
      return false;
    } finally {
      setSaving(false);
    }
  };
  const shared = { usage, canEdit, saving };
  return (
    <div className="grid gap-2 border-t pt-2 text-xs">
      {/* A trial has its own number until it ends. */}
      {setting && !usage.enterpriseTrialEndsAt && (
        <OwnMinutes
          {...shared}
          setting={setting}
          onSave={(minutes) => save(() => setIncludedMinutes(workspaceId, minutes))}
        />
      )}
      {usage.enterprise && (
        <EnterpriseTrial
          {...shared}
          onSave={(enabled) => save(() => setEnterpriseTrial(workspaceId, enabled))}
        />
      )}
      {!canEdit && <p className="text-muted-foreground">An owner or admin can change this.</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

interface SettingProps {
  usage: AccountUsage;
  canEdit: boolean;
  saving: boolean;
}

/** The plan's usual included minutes, and the workspace's own number in their place. */
function OwnMinutes({
  usage,
  setting,
  canEdit,
  saving,
  onSave,
}: SettingProps & {
  setting: IncludedMinutesSetting;
  onSave: (minutes: number | null) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const { own, default: usual } = setting;
  const plan = usage.enterprise ? "GitHub Enterprise" : `the ${planName(setting.plan)} plan`;
  const current = own ?? usual;
  const usualText = usual === null ? null : `${exact(usual)} is usual for ${plan}.`;

  if (draft !== null) {
    const submit = async (event: FormEvent) => {
      event.preventDefault();
      const minutes = Number(draft);
      if (await onSave(minutes === usual ? null : minutes)) setDraft(null);
    };
    return (
      <form onSubmit={(event) => void submit(event)} className="grid gap-1.5">
        <label htmlFor="included-minutes">
          Included minutes a month{usage.enterprise && ` for all of ${usage.enterprise}`}
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="included-minutes"
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_INCLUDED_MINUTES}
            step={1}
            required
            autoFocus
            value={draft}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            aria-describedby="included-minutes-hint"
            className="h-7 w-32 px-2 font-mono text-base tabular-nums md:text-xs"
          />
          <Button type="submit" size="xs" disabled={saving}>
            Save
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={saving}
            onClick={() => setDraft(null)}
          >
            Cancel
          </Button>
        </div>
        <p id="included-minutes-hint" className="text-muted-foreground">
          {usualText} Minutes limits in the Router count against this number. If it's more than
          GitHub gives you, jobs keep going to GitHub after it starts billing.
        </p>
      </form>
    );
  }

  const source =
    own !== null
      ? ["Set by your workspace.", usualText].filter(Boolean).join(" ")
      : usual === null
        ? "Set the number your plan includes."
        : `Usual for ${plan}.`;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <p>
        Included minutes{" "}
        <span className="font-mono tabular-nums">
          {current === null ? "unknown" : exact(current)}
        </span>
        <span className="ml-1.5 text-muted-foreground">{source}</span>
      </p>
      {canEdit && (
        <span className="flex gap-1">
          {own !== null && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={saving}
              onClick={() => void onSave(null)}
            >
              {usual === null ? "Clear" : `Reset to ${exact(usual)}`}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={saving}
            onClick={() => setDraft(String(current ?? ""))}
          >
            Change
          </Button>
        </span>
      )}
    </div>
  );
}

/** Whether the org's enterprise is on a GitHub Enterprise trial: fewer minutes, for 30 days. */
function EnterpriseTrial({
  usage,
  canEdit,
  saving,
  onSave,
}: SettingProps & { onSave: (enabled: boolean) => Promise<boolean> }) {
  const endsAt = usage.enterpriseTrialEndsAt;
  const trial = exact(ENTERPRISE_TRIAL_QUOTA_MINUTES);
  const own = usage.includedMinutes?.own;
  const after = own ? `your ${exact(own)}` : `the paid plan's ${exact(ENTERPRISE_QUOTA_MINUTES)}`;
  return (
    <div className="grid gap-1">
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-px size-3.5 accent-[var(--color-go)]"
          checked={!!endsAt}
          disabled={!canEdit || saving}
          onChange={(event) => void onSave(event.target.checked)}
        />
        {usage.enterprise} is on a GitHub Enterprise trial
      </label>
      <p className="pl-5.5 text-muted-foreground">
        {endsAt
          ? `Counts the trial's ${trial} minutes until ${shortDate(Date.parse(endsAt))}, then ${after}.`
          : `Counts the ${trial} minutes a trial includes for 30 days, then ${after}.`}
      </p>
    </div>
  );
}
