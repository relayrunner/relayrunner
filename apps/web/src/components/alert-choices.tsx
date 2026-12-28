import { CHAT_ALERT_IDS, CHAT_ALERTS, type ChatAlert } from "@relayrunner/email/catalog";

/** The alerts a new chat gets, with what each one is about. */
export function AlertChoices({
  alerts,
  onChange,
  disabled,
}: {
  alerts: ChatAlert[];
  onChange: (alerts: ChatAlert[]) => void;
  disabled: boolean;
}) {
  return (
    <fieldset className="grid gap-1" disabled={disabled}>
      <legend className="mb-1 text-sm font-medium">Alerts to post</legend>
      {CHAT_ALERT_IDS.map((id) => (
        <label key={id} className="flex cursor-pointer gap-3 py-1.5 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-[var(--color-go)]"
            checked={alerts.includes(id)}
            onChange={(e) =>
              onChange(e.target.checked ? [...alerts, id] : alerts.filter((each) => each !== id))
            }
          />
          <span className="grid gap-0.5">
            <span className="font-medium">{CHAT_ALERTS[id].label}</span>
            <span className="text-muted-foreground">{CHAT_ALERTS[id].description}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
