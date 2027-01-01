// Blacksmith measures its allowance in 2-vCPU minutes. Other providers show list
// usage with no allowance deducted, including House where plan credit is shared.
export function estimateUsage(
  total: number,
  share: number,
  rate: number,
  cpus: number,
  allowance = 0,
) {
  const routed = Math.round((total * share) / 100);
  const free = (allowance * 2) / cpus;
  const paid = Math.max(0, routed - free);
  return { routed, other: total - routed, free, paid, amount: paid * rate };
}

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function usageDollars(amount: number) {
  return amount > 0 && amount < 0.01 ? "< $0.01" : money.format(amount);
}
