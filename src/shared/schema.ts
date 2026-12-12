import { z } from "zod";

/** 分類。表示順もこの順。other はどれにも当てはまらないトレンド（芸能・スポーツ等） */
export const CATEGORY_IDS = ["cloud", "ai", "politics", "economy", "finance", "world", "other"] as const;
export const CategoryIdSchema = z.enum(CATEGORY_IDS);
export type CategoryId = z.infer<typeof CategoryIdSchema>;

export const CATEGORY_LABELS: Record<CategoryId, string> = {
  cloud: "クラウド",
  ai: "AI",
  politics: "政治",
  economy: "経済",
  finance: "金融",
  world: "世界情勢",
  other: "その他",
};

export const CATEGORY_DESCRIPTIONS: Record<CategoryId, string> = {
  cloud: "クラウド、開発基盤、インフラ、導入・移行・運用の事例",
  ai: "生成 AI、AI の新機能・業務活用・導入事例・ルール整備",
  politics: "政策、国会、選挙、外交・防衛、行政",
  economy: "国内外の経済、産業、企業、経済政策",
  finance: "金融、市場、株価、為替、金利",
  world: "国際情勢、外交、紛争、各国の動き",
  other: "上記以外（エンタメ、スポーツ、生活、ネットの話題など）",
};

/** UTC の ISO 8601（例: 2026-11-21T22:00:00.000Z）。保存する時刻はすべてこの形式。 */
export const IsoUtcSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/, "UTC ISO 8601 (Z) expected");

/** Asia/Tokyo 基準の日付（YYYY-MM-DD）。 */
export const JstDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** トレンド ID（日付＋トレンド名の SHA-256 先頭 16 桁。日が変われば別 ID） */
export const TrendIdSchema = z.string().regex(/^[0-9a-f]{16}$/);

/** まとめを作った仕組み。rules: AI 不使用（まとめなし） / bedrock: Amazon Bedrock */
export const AssessorInfoSchema = z.object({
  provider: z.enum(["rules", "bedrock"]),
  /** bedrock の場合はモデル ID または推論プロファイル ID */
  model: z.string().nullable(),
});
export type AssessorInfo = z.infer<typeof AssessorInfoSchema>;

/**
 * トレンドの評価（AI によるまとめを含む）。
 * relevanceScore は「関心テーマとの関連度」であり、事実の正確性・社会的重要性・必読度ではない。
 */
export const AssessmentSchema = z.object({
  category: CategoryIdSchema,
  /** AI が代表投稿から作ったまとめ（AI 作成と明示して表示する）。AI を使わない場合は null */
  summary: z.string().min(1).max(200).nullable(),
  relevanceScore: z.number().int().min(0).max(100),
  reason: z.string().min(1).max(200),
  assessor: AssessorInfoSchema,
  assessedAt: IsoUtcSchema,
});
export type Assessment = z.infer<typeof AssessmentSchema>;

const xId = z.string().regex(/^\d{1,25}$/);
const xUsername = z.string().regex(/^[A-Za-z0-9_]{1,50}$/);

/**
 * 代表投稿（X の表示要件に必要な項目だけ）。本文は改変しない（サニタイズは画面側でテキストとして表示することで行う）。
 * 削除・変更への追随のため、本文を持つのは最新の日のデータだけ（過去の日のデータからはバッチが消す）。
 */
export const PostSchema = z.object({
  id: xId,
  text: z.string().min(1).max(25_000),
  createdAt: IsoUtcSchema.nullable(),
  author: z.object({
    id: xId,
    name: z.string().max(200),
    username: xUsername,
    /** X が返したアイコンの URL（https・pbs.twimg.com のみ）。バッチでは画像を取得・保存しない */
    profileImageUrl: z.string().url().nullable(),
  }),
});
export type Post = z.infer<typeof PostSchema>;

/**
 * 過去の日との関係（バッチが日次データを作るときに、過去の日のトレンド名と AI のまとめから計算する）。
 * 同じトレンドかどうかは名前を正規化して比べる（NFKC・小文字・先頭の # と空白を除く）。
 */
export const TrendHistorySchema = z.object({
  /** この日を含めて何日連続で上位に入ったか（1 = 前日には入っていない） */
  streakDays: z.number().int().min(1).max(400),
  /** この日より前に上位に入った直近の日（遡る範囲内。なければ null） */
  previousDate: JstDateSchema.nullable(),
  /** 遡る範囲（この日を含む）で上位に入った日数 */
  appearances: z.number().int().min(1).max(400),
  /** この日より前に上位に入った日（新しい順。投稿本文・投稿者は含めない） */
  timeline: z
    .array(z.object({ date: JstDateSchema, rank: z.number().int().min(1).max(100), name: z.string().min(1).max(300), summary: z.string().min(1).max(200).nullable() }))
    .max(10),
});
export type TrendHistory = z.infer<typeof TrendHistorySchema>;

export const TrendSchema = z.object({
  id: TrendIdSchema,
  /** X のトレンド順位（1 始まり） */
  rank: z.number().int().min(1).max(100),
  /** トレンド名（原文のまま） */
  name: z.string().min(1).max(300),
  /** 直近 24 時間の投稿数（X が 1,000 件以上のときだけ返す） */
  tweetCount: z.number().int().nonnegative().nullable(),
  /** 表示用の分類（評価がなければ other） */
  category: CategoryIdSchema,
  /** keyword: トレンドではなく、設定したキーワードで検索した話題（省略時はトレンド） */
  source: z.enum(["trend", "keyword"]).optional(),
  /** トレンド名に含まれる関心テーマのキーワード（キーワード一致。テーマごとに 1 語） */
  interestMatches: z.array(z.object({ theme: z.string().max(80), keyword: z.string().max(80) })).max(20).optional(),
  assessment: AssessmentSchema.optional(),
  /** 同じ出来事の話題と AI が判断したトレンドのまとまり。値はまとまりの中で最も順位が高いトレンドの ID（単独なら持たない） */
  groupId: TrendIdSchema.optional(),
  history: TrendHistorySchema.optional(),
  /** 代表投稿。最新の日だけ持つ */
  posts: z.array(PostSchema).max(100),
  /** 代表投稿の取得に失敗した場合の理由 */
  postsError: z.string().max(200).optional(),
});
export type Trend = z.infer<typeof TrendSchema>;

export const UsageSchema = z.object({
  /** X API のリクエスト数・返された投稿数・ユーザー数（費用の目安） */
  xRequests: z.number().int().nonnegative(),
  xTrendRequests: z.number().int().nonnegative(),
  xPostReads: z.number().int().nonnegative(),
  xUserReads: z.number().int().nonnegative(),
  /** 公式単価で計算した X API の推定費用（USD。同日の重複除外は考慮しない上限値） */
  xEstimatedUsd: z.number().nonnegative(),
  aiCalls: z.number().int().nonnegative(),
  aiTrends: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof UsageSchema>;

export const emptyUsage = (): Usage => ({
  xRequests: 0,
  xTrendRequests: 0,
  xPostReads: 0,
  xUserReads: 0,
  xEstimatedUsd: 0,
  aiCalls: 0,
  aiTrends: 0,
  inputTokens: 0,
  outputTokens: 0,
});

export const DailyReportSchema = z.object({
  schemaVersion: z.literal(3),
  date: JstDateSchema,
  generatedAt: IsoUtcSchema,
  /** ok: トレンドと代表投稿をすべて取得 / partial: 一部の代表投稿を取得できなかった */
  status: z.enum(["ok", "partial"]),
  location: z.object({ woeid: z.number().int(), name: z.string().max(100) }),
  trends: z.array(TrendSchema),
  interests: z.array(z.string()),
  /** 「関心に合いそう」とする関連度の下限（バッチの設定を転記） */
  minRelevanceScore: z.number().int().min(0).max(100),
  /** 投稿本文を消した（過去の日のデータ）か */
  postsRemoved: z.boolean(),
  /** 経緯（history）の計算に使った過去の日数（遡る範囲内で日次データがあった日の数）。0 なら「初登場」とは言えない */
  historyDays: z.number().int().nonnegative().optional(),
  stats: z.object({ usage: UsageSchema }),
});
export type DailyReport = z.infer<typeof DailyReportSchema>;

export const IndexEntrySchema = z.object({
  date: JstDateSchema,
  trendCount: z.number().int().nonnegative(),
  status: z.enum(["ok", "partial"]),
  generatedAt: IsoUtcSchema,
});

/** latest への参照。日次データの保存・検証完了後にのみ更新する。 */
export const DigestIndexSchema = z.object({
  schemaVersion: z.literal(3),
  latestDate: JstDateSchema,
  lastSuccessAt: IsoUtcSchema,
  dates: z.array(IndexEntrySchema),
});
export type DigestIndex = z.infer<typeof DigestIndexSchema>;

/** 直近の実行結果。失敗時もここだけは更新する（index は触らない）。 */
export const LastRunSchema = z.object({
  schemaVersion: z.literal(3),
  at: IsoUtcSchema,
  date: JstDateSchema,
  status: z.enum(["ok", "partial", "failed", "skipped"]),
  message: z.string().optional(),
  /** その実行の使用量（X API の推定費用を含む） */
  usage: UsageSchema.optional(),
});
export type LastRun = z.infer<typeof LastRunSchema>;

/** 評価キャッシュ（内部データ）。同じ前提のトレンドを再評価しない */
export const CachedAssessmentSchema = z.object({
  date: JstDateSchema,
  key: z.string(),
  assessment: AssessmentSchema,
});

export const StateSchema = z.object({
  schemaVersion: z.literal(3),
  /** トレンド ID → 評価 */
  assessments: z.record(z.string(), CachedAssessmentSchema),
  /** 日付 → 同じ話題のまとまり（前提が同じなら再び AI に送らない） */
  groupings: z.record(z.string(), z.object({ key: z.string(), groups: z.array(z.array(TrendIdSchema)) })).optional(),
  usageByDate: z.record(z.string(), UsageSchema),
});
export type State = z.infer<typeof StateSchema>;

/**
 * ストレージのキー。
 * - 自分用画面が取得するデータ（認証付きで配信）: index.json / status/ / reports/
 * - 内部データ（配信しない）: state/ / locks/
 * AWS では前者はサイト用バケットの data/ 配下、後者は別の内部用バケットに保存する。
 */
export const STORAGE_KEYS = {
  index: "index.json",
  lastRun: "status/last-run.json",
  state: "state/trends.json",
  lock: "locks/batch.lock",
  report: (date: string) => `reports/${date}.json`,
} as const;

export const INTERNAL_KEY_PREFIXES = ["state/", "locks/"] as const;

export function isInternalKey(key: string): boolean {
  return INTERNAL_KEY_PREFIXES.some((p) => key.startsWith(p));
}

/**
 * 画面用 JSON の Cache-Control（S3 オブジェクトのメタデータ）。
 * 自分専用のデータのため private（共有キャッシュに保存させない）。ブラウザーは毎回再検証する。
 */
export function cacheControlFor(_key: string): string {
  return "private, no-cache";
}

/** X の投稿・プロフィール・検索の URL（画面とテストで共用。https://x.com のみ） */
export const xUrls = {
  post: (username: string, id: string) => `https://x.com/${encodeURIComponent(username)}/status/${encodeURIComponent(id)}`,
  profile: (username: string) => `https://x.com/${encodeURIComponent(username)}`,
  search: (q: string) => `https://x.com/search?${new URLSearchParams({ q, src: "trend_click" }).toString()}`,
};
