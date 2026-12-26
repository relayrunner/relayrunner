/** "20 minutes", "3 hours", "2 days": how long something has been going on, roughly. */
export function sinceText(since: Date, now = new Date()) {
  const minutes = Math.max(1, Math.round((now.getTime() - since.getTime()) / 60_000));
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
  if (minutes < 120) return unit(minutes, "minute");
  const hours = Math.round(minutes / 60);
  return hours < 48 ? unit(hours, "hour") : unit(Math.round(hours / 24), "day");
}
