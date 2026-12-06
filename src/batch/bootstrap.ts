import { createStorageFromEnv } from "../shared/storage";
import { createAssessor } from "./assess";
import { loadBatchEnv, loadInterests, type BatchEnv } from "./config";
import { runDaily, type RunOutcome } from "./run";
import { HttpXClient, type XClient } from "./x/client";
import { OfflineXClient } from "./x/offline";
import { loadBearerToken } from "./x/token";

export interface RunOptions {
  /** 架空の X（ネットワーク・トークンなし）で実行する。ローカル確認用 */
  offline?: boolean;
  /** 実行環境が許す残り時間（Lambda の場合）。BATCH_MAX_RUNTIME_MS と小さい方を使う */
  maxRuntimeMs?: number;
  env?: Record<string, string | undefined>;
}

/** CLI と Lambda 共通: 環境変数から依存を組み立てて 1 回実行する */
export async function runFromEnv(opts: RunOptions): Promise<RunOutcome> {
  const raw = opts.env ?? process.env;
  const loaded = loadBatchEnv(raw);
  const env: BatchEnv = {
    ...loaded,
    ...(opts.maxRuntimeMs !== undefined ? { BATCH_MAX_RUNTIME_MS: Math.max(10_000, Math.min(loaded.BATCH_MAX_RUNTIME_MS, opts.maxRuntimeMs)) } : {}),
    ...(opts.offline ? { X_WOEID: loaded.X_WOEID ?? 1, X_EXPECTED_COUNTRY_CODE: undefined } : {}),
  };
  const interests = await loadInterests(env.INTERESTS_FILE);
  const assessor = createAssessor(env);
  const x = async (): Promise<XClient> =>
    opts.offline ? new OfflineXClient() : new HttpXClient({ bearerToken: await loadBearerToken(env), timeoutMs: env.X_TIMEOUT_MS, maxBytes: env.X_MAX_BYTES });
  console.log(
    JSON.stringify({
      msg: "batch start",
      assessor: assessor?.info ?? { provider: "rules", model: null },
      offline: !!opts.offline,
      woeid: env.X_WOEID ?? null,
      maxTrends: env.X_MAX_TRENDS,
      postsPerTrend: env.X_POSTS_PER_TREND,
      maxPostReadsPerDay: env.X_MAX_POST_READS_PER_DAY,
      themes: interests.themes.map((t) => t.id),
      maxRuntimeMs: env.BATCH_MAX_RUNTIME_MS,
    }),
  );
  const outcome = await runDaily({ storage: createStorageFromEnv(raw), x, assessor, interests, env });
  console.log(JSON.stringify({ msg: "batch end", ...outcome }));
  return outcome;
}
