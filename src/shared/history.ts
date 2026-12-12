import { addDays } from "./date";
import type { DailyReport, Trend, TrendHistory } from "./schema";

/** 経緯を遡る日数（この日を含まない） */
export const HISTORY_LOOKBACK_DAYS = 30;
/** 経緯に載せる過去の日の最大数 */
export const HISTORY_TIMELINE_MAX = 7;

/** 同じトレンドかどうかを比べるための名前（NFKC・小文字・先頭の #・空白を除く。表示には使わない） */
export function trendNameKey(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/\s+/g, "");
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400_000);
}

/**
 * 過去の日次データ（トレンド名・順位・AI のまとめだけを使う）から、各トレンドの経緯を計算する。
 * past はこの日より前の日次データ（順不同。遡る範囲外は無視する）。
 */
export function buildHistories(date: string, trends: Pick<Trend, "id" | "name">[], past: DailyReport[]): { histories: Map<string, TrendHistory>; historyDays: number } {
  const from = addDays(date, -HISTORY_LOOKBACK_DAYS);
  const days = past.filter((r) => r.date < date && r.date >= from).sort((a, b) => b.date.localeCompare(a.date));
  // 名前 → 日付ごとの出現（同じ日に正規化後の名前が重なったら順位の高い方）
  const seen = new Map<string, Map<string, TrendHistory["timeline"][number]>>();
  for (const r of days) {
    for (const t of r.trends) {
      if (t.source === "keyword") continue;
      const k = trendNameKey(t.name);
      const byDate = seen.get(k) ?? new Map();
      const prev = byDate.get(r.date);
      if (!prev || t.rank < prev.rank) byDate.set(r.date, { date: r.date, rank: t.rank, name: t.name, summary: t.assessment?.summary ?? null });
      seen.set(k, byDate);
    }
  }
  const histories = new Map<string, TrendHistory>();
  for (const t of trends) {
    const byDate = seen.get(trendNameKey(t.name));
    const timeline = byDate ? [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date)) : [];
    let streakDays = 1;
    while (byDate?.has(addDays(date, -streakDays))) streakDays++;
    histories.set(t.id, {
      streakDays,
      previousDate: timeline[0]?.date ?? null,
      appearances: timeline.length + 1,
      timeline: timeline.slice(0, HISTORY_TIMELINE_MAX),
    });
  }
  return { histories, historyDays: days.length };
}

/** 画面用の短いラベル（連続・再浮上・初登場）。初登場は過去のデータがある場合だけ */
export function historyLabel(date: string, h: TrendHistory | undefined, historyDays: number | undefined): string | null {
  if (!h) return null;
  if (h.streakDays >= 2) return `${h.streakDays}日連続`;
  if (h.previousDate) return `${daysBetween(h.previousDate, date)}日ぶり`;
  if (historyDays && historyDays > 0) return "初登場";
  return null;
}
