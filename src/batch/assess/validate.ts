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
