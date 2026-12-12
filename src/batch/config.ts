import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

// ---------------- 関心テーマ ----------------
export const InterestsFileSchema = z.object({
  themes: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9-]+$/),
        label: z.string().min(1).max(60),
        /** トレンド名とのキーワード一致に使う（大文字小文字・全角半角は区別しない） */
        keywords: z.array(z.string().min(1).max(40)).max(30).default([]),
      }),
    )
    .min(1)
    .max(20),
  /**
   * トレンドとは別に、毎日 X で検索して載せるキーワード（技術分野など）。
   * 1 語ごとに recent search を 1 回（投稿 10 件・費用は代表投稿 1 トレンド分）行う。トレンドと同じ名前なら重複させない
   */
  searchKeywords: z.array(z.string().min(1).max(40)).max(10).default([]),
});
export type Interests = z.infer<typeof InterestsFileSchema>;

export async function loadInterests(path: string): Promise<Interests> {
  return InterestsFileSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

/** 関心テーマの内容のハッシュ（変更されたら再評価する） */
export function interestsHash(i: Interests): string {
  return createHash("sha256").update(JSON.stringify(i.themes)).digest("hex").slice(0, 16);
}

const fold = (s: string) => s.normalize("NFKC").toLowerCase();

/** トレンド名に含まれる関心キーワード（テーマごとに最初の 1 語。外部には送らない） */
export function keywordMatches(text: string, interests: Interests): Array<{ themeLabel: string; keyword: string }> {
  const t = fold(text);
  const out: Array<{ themeLabel: string; keyword: string }> = [];
  for (const theme of interests.themes) {
    const k = theme.keywords.find((kw) => t.includes(fold(kw)));
    if (k) out.push({ themeLabel: theme.label, keyword: k });
  }
  return out;
}

// ---------------- X API の単価 ----------------
/**
 * X API（従量課金）の公式単価（USD）。推定費用の表示と上限の計算にだけ使う。
 * 出典: https://docs.x.com/x-api/getting-started/pricing（2026-12-06 確認）。改定されたらここを直す。
 */
export const X_PRICES = {
  trendRequest: 0.01,
  postRead: 0.005,
  userRead: 0.01,
} as const;

// ---------------- 環境変数 ----------------
const int = (def: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(def);

/** 環境変数の設定値。上限値はすべて設定可能、ただし過大な値は拒否する。 */
export const BatchEnvSchema = z.object({
  /** mock: AI を使わない（まとめなし・キーワード一致のみ。既定） / bedrock: Amazon Bedrock Converse API */
  AI_PROVIDER: z.enum(["mock", "bedrock"]).default("mock"),
  /** Bedrock のモデル ID または推論プロファイル ID（候補は README）。既定値は置かない */
  BEDROCK_MODEL_ID: z.string().regex(/^[a-z0-9.:\-]+$/i, "invalid model id").optional(),
  BEDROCK_REGION: z.string().optional(),
  AWS_REGION: z.string().optional(),
  /** 1 回の AI 呼び出しにまとめるトレンド数 */
  AI_BATCH_SIZE: int(5, 1, 20),
  /** 1 回の AI 呼び出しの出力トークン上限 */
  AI_MAX_OUTPUT_TOKENS: int(3000, 256, 8000),
  /** スロットリング・一時障害時の再試行回数（初回を含まない） */
  AI_MAX_RETRIES: int(2, 0, 5),
  AI_TIMEOUT_MS: int(60000, 5000, 300000),
  /** 1 日あたり AI に送るトレンド数の上限（再実行を含む日単位） */
  MAX_AI_TRENDS_PER_DAY: int(30, 0, 200),
  /** 「関心に合いそう」とする関連度の下限（0〜100） */
  MIN_RELEVANCE_SCORE: int(60, 0, 100),

  /** トレンドの地域（WOEID）。既定値は置かない（README 参照） */
  X_WOEID: z.coerce.number().int().positive().optional(),
  /** 取得結果の地域の国コードがこれと違えば失敗にする（WOEID の設定誤りの検出。空なら検査しない） */
  X_EXPECTED_COUNTRY_CODE: z.string().regex(/^[A-Z]{2}$/).optional(),
  /** 取得するトレンド数（X API の上限 50） */
  X_MAX_TRENDS: int(10, 1, 50),
  /** トレンドごとの代表投稿数（X API の recent search は 10〜100） */
  X_POSTS_PER_TREND: int(10, 10, 100),
  /** 1 日に読む投稿数の上限（再実行を含む。費用の上限。超えそうなら代表投稿の取得をやめる） */
  X_MAX_POST_READS_PER_DAY: int(300, 0, 10000),
  X_TIMEOUT_MS: int(15000, 1000, 60000),
  X_MAX_BYTES: int(2_000_000, 10_000, 10_000_000),
  /** ローカル実行用の Bearer Token（.env に書く。Lambda では使わない） */
  X_BEARER_TOKEN: z.string().optional(),
  /** Lambda 用: Bearer Token を入れた SSM パラメーター（SecureString）の名前 */
  X_BEARER_TOKEN_PARAM: z.string().regex(/^\/[A-Za-z0-9_.\-/]+$/).optional(),

  BATCH_MAX_RUNTIME_MS: int(780_000, 10_000, 3_600_000),
  /** 内部の評価キャッシュ・使用量を残す日数 */
  STATE_RETENTION_DAYS: int(30, 7, 3650),
  INTERESTS_FILE: z.string().default("config/interests.json"),
});
export type BatchEnv = z.infer<typeof BatchEnvSchema>;

export function loadBatchEnv(env: Record<string, string | undefined> = process.env): BatchEnv {
  // 空文字は未設定扱い
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  return BatchEnvSchema.parse(cleaned);
}
