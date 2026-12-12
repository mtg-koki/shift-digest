import { CATEGORY_IDS, type CategoryId, type Trend } from "../shared/schema";
import type { Marks } from "./marks";

/** トレンド一覧の絞り込み条件（URL のクエリと相互変換する） */
export interface ReaderFilter {
  category: CategoryId | null;
  /** 関心に合いそうなトレンドだけ（キーワード一致、または関連度が下限以上） */
  interestOnly: boolean;
  showHidden: boolean;
}

export const emptyFilter = (): ReaderFilter => ({ category: null, interestOnly: false, showHidden: false });

/** 関心に合いそうか。関連度は関心テーマとの近さで、重要度ではない */
export function isInterest(t: Trend, minScore: number): boolean {
  return !!t.interestMatches?.length || (t.assessment?.assessor.provider === "bedrock" && t.assessment.relevanceScore >= minScore);
}

export function filterTrends(trends: Trend[], f: ReaderFilter, marks: Marks, minScore: number): Trend[] {
  return trends.filter((t) => {
    if (f.category && t.category !== f.category) return false;
    if (f.interestOnly && !isInterest(t, minScore)) return false;
    if (!f.showHidden && marks.hidden[t.id]) return false;
    return true;
  });
}

/**
 * 同じ話題のトレンド（groupId が同じもの）を 1 つにまとめる。並びは元の順で、各まとまりは最初に現れたトレンドが代表になる
 * （絞り込みで代表が外れた場合は、残ったうちの最初のもの）。
 */
export function groupTrends(trends: Trend[]): Array<{ head: Trend; members: Trend[] }> {
  const out: Array<{ head: Trend; members: Trend[] }> = [];
  const byGroup = new Map<string, { head: Trend; members: Trend[] }>();
  for (const t of trends) {
    const g = t.groupId ? byGroup.get(t.groupId) : undefined;
    if (g) {
      g.members.push(t);
      continue;
    }
    const entry = { head: t, members: [] as Trend[] };
    if (t.groupId) byGroup.set(t.groupId, entry);
    out.push(entry);
  }
  return out;
}

export function filterFromQuery(sp: URLSearchParams): ReaderFilter {
  const c = sp.get("category");
  return {
    category: (CATEGORY_IDS as readonly string[]).includes(c ?? "") ? (c as CategoryId) : null,
    interestOnly: sp.get("interest") === "1",
    showHidden: sp.get("hidden") === "1",
  };
}

/** 絞り込み条件を URL にする（日付別ページなら date を残す） */
export function filterToQuery(f: ReaderFilter, date: string | null = null): string {
  const q = new URLSearchParams();
  if (date) q.set("date", date);
  if (f.category) q.set("category", f.category);
  if (f.interestOnly) q.set("interest", "1");
  if (f.showHidden) q.set("hidden", "1");
  const s = q.toString();
  return s ? `/?${s}` : "/";
}
