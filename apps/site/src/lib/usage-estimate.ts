export function estimateUsage(total: number, share: number, rate: number, free = 0, fee = 0) {
  const routed = Math.round((total * share) / 100);
  const paid = Math.max(0, routed - free);
  return { routed, other: total - routed, free, paid, amount: fee + paid * rate };
}

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function usageDollars(amount: number) {
  return amount > 0 && amount < 0.01 ? "< $0.01" : money.format(amount);
}
