const countFields = ["requests", "fallbacks", "total_tokens", "cloud_tokens", "local_tokens"] as const;

type UsageTotals = Record<typeof countFields[number], number> & { estimated_cost_usd: number };
type DailyUsage = Pick<UsageTotals, "total_tokens" | "estimated_cost_usd"> & { date: string };

export interface ProviderTelemetry {
  totals: UsageTotals | null;
  dailyHistory: DailyUsage[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCost(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function decodeTotals(value: unknown, available: unknown): UsageTotals | null {
  if (!isRecord(value)) return null;
  const { requests, fallbacks, total_tokens, cloud_tokens, local_tokens, estimated_cost_usd } = value;
  if (!isCount(requests) || !isCount(fallbacks) || !isCount(total_tokens)
    || !isCount(cloud_tokens) || !isCount(local_tokens) || !isCost(estimated_cost_usd)) return null;
  // Older Harness versions also return all-zero totals when the runtime is
  // unreachable. Only explicit availability makes that a reported zero.
  if (available !== true && requests === 0 && total_tokens === 0 && estimated_cost_usd === 0) return null;
  return { requests, fallbacks, total_tokens, cloud_tokens, local_tokens, estimated_cost_usd };
}

export function decodeProviderTelemetry(value: unknown): ProviderTelemetry | null {
  if (!isRecord(value) || (value.available !== undefined && value.available !== true)) return null;

  const dailyHistory: DailyUsage[] = [];
  const dates = new Set<string>();
  if (Array.isArray(value.daily_history)) {
    for (const entry of value.daily_history.slice(-14)) {
      if (!isRecord(entry)) continue;
      const { date, total_tokens, estimated_cost_usd } = entry;
      if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || dates.has(date)
        || !isCount(total_tokens) || !isCost(estimated_cost_usd)) continue;
      dates.add(date);
      dailyHistory.push({ date, total_tokens, estimated_cost_usd });
    }
  }

  return { totals: decodeTotals(value.totals, value.available), dailyHistory };
}
