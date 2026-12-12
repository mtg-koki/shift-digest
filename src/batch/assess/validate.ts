import { z } from "zod";
import { CategoryIdSchema } from "../../shared/schema";

const noUrl = (s: string) => !/https?:\/\/|www\.|[a-z0-9-]+\.(com|jp|net|org|io|co)\b/i.test(s);
const noMarkup = (s: string) => !/<[a-z/!]/i.test(s);
const noMention = (s: string) => !/@[A-Za-z0-9_]{1,15}/.test(s);

/** AI 出力 1 件の形（厳密）。余分なキー（url 等）は受け付けない */
export const AiAssessmentSchema = z
  .object({
    trendId: z.string(),
    category: CategoryIdSchema,
    summary: z.string().trim().min(1).max(150),
    relevanceScore: z.number().int().min(0).max(100),
    reason: z.string().trim().min(1).max(120),
  })
  .strict()
  .refine((v) => noUrl(v.summary) && noUrl(v.reason), { message: "must not contain URLs" })
  .refine((v) => noMarkup(v.summary) && noMarkup(v.reason), { message: "must not contain markup" })
  .refine((v) => noMention(v.summary) && noMention(v.reason), { message: "must not contain @usernames" });
export type AiAssessment = z.infer<typeof AiAssessmentSchema>;

export interface ParsedAssessments {
  accepted: Map<string, AiAssessment>;
  rejected: Array<{ trendId?: string; reason: string }>;
}

/**
 * AI 出力を検証する。
 * - 入力にないトレンド ID・重複 ID・不正なスコア/分類・URL やタグ・@ユーザー名を含む文は受け入れない（その 1 件だけ捨てる）
 * - 形が全体的に不正なら全件不採用
 */
export function parseAssessments(raw: unknown, inputIds: Set<string>): ParsedAssessments {
  const accepted = new Map<string, AiAssessment>();
  const rejected: ParsedAssessments["rejected"] = [];
  const list =
    raw && typeof raw === "object" && Array.isArray((raw as { trends?: unknown }).trends) ? (raw as { trends: unknown[] }).trends : null;
  if (!list) return { accepted, rejected: [{ reason: "output is not {trends: [...]}" }] };
  const seen = new Set<string>();
  for (const item of list) {
    const id = item && typeof item === "object" ? String((item as { trendId?: unknown }).trendId ?? "") : "";
    if (!inputIds.has(id)) {
      rejected.push({ trendId: id || undefined, reason: "unknown trendId" });
      continue;
    }
    if (seen.has(id)) {
      // 重複 ID は曖昧なので、そのトレンドの評価はすべて捨てる
      accepted.delete(id);
      rejected.push({ trendId: id, reason: "duplicate trendId" });
      continue;
    }
    seen.add(id);
    const p = AiAssessmentSchema.safeParse(item);
    if (!p.success) {
      rejected.push({ trendId: id, reason: p.error.issues[0]?.message ?? "invalid" });
      continue;
    }
    accepted.set(id, p.data);
  }
  return { accepted, rejected };
}

/** 1 回のグループ分けで受け付ける組の数・組の大きさの上限 */
const MAX_GROUPS = 20;
const MAX_GROUP_SIZE = 10;

/**
 * グループ分けの出力を検証する。
 * - 形が不正なら組なし
 * - 組ごとに検査し、未知の ID・同じ組の中の重複・余分なキー・2 件未満の組は、その組だけ捨てる
 * - 複数の組に入ったトレンドは曖昧なので、そのトレンドを含む組をすべて捨てる
 */
export function parseGroups(raw: unknown, inputIds: Set<string>): { groups: string[][]; rejected: string[] } {
  const rejected: string[] = [];
  const list =
    raw && typeof raw === "object" && Array.isArray((raw as { groups?: unknown }).groups) ? (raw as { groups: unknown[] }).groups : null;
  if (!list) return { groups: [], rejected: ["output is not {groups: [...]}"] };
  const GroupSchema = z.object({ trendIds: z.array(z.string()).min(2).max(MAX_GROUP_SIZE) }).strict();
  const candidates: string[][] = [];
  for (const item of list.slice(0, MAX_GROUPS)) {
    const p = GroupSchema.safeParse(item);
    if (!p.success) {
      rejected.push("invalid group");
      continue;
    }
    const ids = p.data.trendIds;
    if (ids.some((id) => !inputIds.has(id))) {
      rejected.push("unknown trendId");
      continue;
    }
    if (new Set(ids).size !== ids.length) {
      rejected.push("duplicate trendId in a group");
      continue;
    }
    candidates.push(ids);
  }
  if (list.length > MAX_GROUPS) rejected.push("too many groups");
  const count = new Map<string, number>();
  for (const g of candidates) for (const id of g) count.set(id, (count.get(id) ?? 0) + 1);
  const groups = candidates.filter((g) => {
    const ok = g.every((id) => count.get(id) === 1);
    if (!ok) rejected.push("trendId in more than one group");
    return ok;
  });
  return { groups, rejected };
}
