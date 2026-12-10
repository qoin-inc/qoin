import type { SupabaseClient } from "@supabase/supabase-js";

const jstMonthFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
});

export const linePushBillingMonth = (sentAt: Date) => jstMonthFormat.format(sentAt);

export const getSystemUsagePushCounts = async (
  client: SupabaseClient,
  billingMonth: string,
  range: { start: string; end: string },
) => {
  const startMonth = process.env.SYSTEM_USAGE_LINE_PUSH_BILLING_START_MONTH?.trim();
  if (startMonth && !/^\d{4}-(0[1-9]|1[0-2])$/.test(startMonth)) {
    throw new Error("LINE通知の新集計を適用する開始月はYYYY-MM形式で設定してください。");
  }

  const counts = new Map<string, number>();
  if (startMonth && billingMonth >= startMonth) {
    const { data, error } = await client.rpc("system_usage_line_push_counts", {
      p_month: billingMonth,
      p_month_end: range.end,
    });
    if (error) throw new Error(error.message);

    for (const { neighborhood_id, accepted_count } of data || []) {
      counts.set(String(neighborhood_id), Number(accepted_count));
    }
    return counts;
  }

  const { data, error } = await client.from("circulars").select("neighborhood_id")
    .eq("is_pushed", true).gte("created_at", range.start).lt("created_at", range.end).limit(20000);
  if (error) throw new Error(error.message);

  for (const { neighborhood_id } of data || []) {
    const townId = String(neighborhood_id);
    counts.set(townId, (counts.get(townId) ?? 0) + 1);
  }
  return counts;
};
