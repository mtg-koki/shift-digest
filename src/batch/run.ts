import { createHash } from "node:crypto";
import type { z } from "zod";
import { addDays, jstDate } from "../shared/date";
import { buildHistories, HISTORY_LOOKBACK_DAYS } from "../shared/history";
import {
  DailyReportSchema,
  DigestIndexSchema,
  emptyUsage,
  StateSchema,
  STORAGE_KEYS,
  type Assessment,
  type AssessorInfo,
  type DailyReport,
  type DigestIndex,
  type LastRun,
  type Post,
  type State,
  type Trend,
  type Usage,
} from "../shared/schema";
import type { Storage } from "../shared/storage";
import { AssessRejected, GROUP_POSTS_PER_TREND, GROUP_PROMPT_VERSION, parseAssessments, parseGroups, PROMPT_VERSION, type Assessor } from "./assess";
import { interestsHash, keywordMatches, X_PRICES, type BatchEnv, type Interests } from "./config";
import { searchQuery, type XClient } from "./x/client";

export type RunOutcome =
  | { status: "ok" | "partial"; date: string; trends: number; usage: Usage }
  | { status: "skipped"; date: string; reason: string }
  | { status: "failed"; date: string; reason: string; usage?: Usage };

export interface RunDeps {
  storage: Storage;
  /** X API のクライアントを作る（トークンの読み込みを含む。失敗は実行の失敗として記録する） */
  x: () => Promise<XClient>;
  /** null なら AI を使わない（まとめなし・キーワード一致のみ） */
  assessor: Assessor | null;
  interests: Interests;
  env: BatchEnv;
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * ロックの有効期限。Lambda の最大実行時間（15 分）より長くし、更新（延長）は行わない。
 * 異常終了した実行のロックは期限後に次の実行が奪う。
 */
export const LOCK_TTL_SECONDS = 16 * 60;

const RULES: AssessorInfo = { provider: "rules", model: null };

async function readJson<T>(storage: Storage, key: string, schema: z.ZodType<T>): Promise<T | null> {
  const text = await storage.getText(key);
  if (text === null) return null;
  return schema.parse(JSON.parse(text));
}

const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";
const freshState = (): State => ({ schemaVersion: 3, assessments: {}, usageByDate: {} });

async function loadState(storage: Storage, log: NonNullable<RunDeps["log"]>): Promise<State> {
  const text = await storage.getText(STORAGE_KEYS.state);
  if (text === null) return freshState();
  const parsed = StateSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    log("state is not readable; starting fresh");
    return freshState();
  }
  return parsed.data;
}

/** トレンド ID: 日付＋トレンド名（同じトレンドでも日が変われば別のもの。既読等も日ごと） */
export function trendId(date: string, name: string): string {
  return createHash("sha256").update(`${date}\n${name}`).digest("hex").slice(0, 16);
}

/** 評価の前提。トレンド名・代表投稿・関心テーマ・評価器（モデル）・プロンプト版のどれかが変われば再評価する */
export function assessmentKey(name: string, posts: Post[], interests: Interests, assessor: AssessorInfo): string {
  return createHash("sha256")
    .update([name, posts.map((p) => p.id).join(","), interestsHash(interests), assessor.provider, assessor.model ?? "", PROMPT_VERSION].join("\n"))
    .digest("hex")
    .slice(0, 24);
}

/** AI を使わない評価（キーワード一致だけ。まとめは作らない） */
export function ruleAssessment(name: string, interests: Interests, at: string): Assessment {
  const m = keywordMatches(name, interests);
  return {
    category: "other",
    summary: null,
    relevanceScore: m.length ? Math.min(100, 60 + 10 * (m.length - 1)) : 0,
    reason: m.length
      ? `関心テーマ「${m.map((x) => x.themeLabel).join("」「")}」のキーワード「${m.map((x) => x.keyword).join("」「")}」がトレンド名に含まれるため`
      : "トレンド名に関心テーマのキーワードは含まれていません",
    assessor: RULES,
    assessedAt: at,
  };
}

function addX(u: Usage, t: { trendRequests?: number; requests?: number; posts?: number; users?: number }) {
  const trendRequests = t.trendRequests ?? 0;
  const posts = t.posts ?? 0;
  const users = t.users ?? 0;
  u.xRequests += (t.requests ?? 0) + trendRequests;
  u.xTrendRequests += trendRequests;
  u.xPostReads += posts;
  u.xUserReads += users;
  u.xEstimatedUsd = Math.round((u.xEstimatedUsd + trendRequests * X_PRICES.trendRequest + posts * X_PRICES.postRead + users * X_PRICES.userRead) * 1000) / 1000;
}

/**
 * バッチ本体（既定は 1 日 1 回。同じ日に再実行してもよい）。
 * X のトレンドを取り、トレンドごとに代表投稿を検索し、AI でまとめて、当日の日次データを作り直す。
 * 書き込み順: state（評価キャッシュ・使用量） → report → 読み戻し検証 → index → 過去の日の投稿本文の削除 → last-run
 * index（latest 参照）は report の検証後にしか更新しないため、途中で失敗しても前回の正常データが表示され続ける。
 */
export async function runDaily(deps: RunDeps): Promise<RunOutcome> {
  const now = (deps.now ?? (() => new Date()))();
  const date = jstDate(now);
  const log = deps.log ?? ((m, e) => console.log(JSON.stringify({ msg: m, ...e })));
  const { storage } = deps;

  const lock = await storage.tryLock(STORAGE_KEYS.lock, LOCK_TTL_SECONDS);
  if (!lock) {
    log("another run is in progress; skipping");
    return { status: "skipped", date, reason: "locked" };
  }
  const runUsage = emptyUsage();
  try {
    const outcome = await runLocked(deps, now, date, log, runUsage);
    await writeLastRun(storage, { schemaVersion: 3, at: new Date().toISOString(), date, status: outcome.status, usage: runUsage });
    return outcome;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    log("run failed", { error: reason });
    await writeLastRun(storage, { schemaVersion: 3, at: new Date().toISOString(), date, status: "failed", message: reason.slice(0, 300), usage: runUsage }).catch(
      () => undefined,
    );
    return { status: "failed", date, reason, usage: runUsage };
  } finally {
    await lock.release();
  }
}

async function writeLastRun(storage: Storage, lr: LastRun) {
  await storage.putText(STORAGE_KEYS.lastRun, json(lr));
}

async function runLocked(deps: RunDeps, now: Date, date: string, log: NonNullable<RunDeps["log"]>, runUsage: Usage): Promise<Extract<RunOutcome, { status: "ok" | "partial" }>> {
  const { storage, env, interests } = deps;
  // 実行時間の上限は実時計で測る（now は日付計算用で、テストでは固定値になる）
  const deadline = Date.now() + env.BATCH_MAX_RUNTIME_MS;
  const signal = () => AbortSignal.timeout(Math.max(1000, deadline - Date.now()));
  if (!env.X_WOEID) throw new Error("X_WOEID is not configured");

  const state = await loadState(storage, log);
  const usage: Usage = { ...emptyUsage(), ...state.usageByDate[date] };
  const count = (t: Parameters<typeof addX>[1]) => {
    addX(usage, t);
    addX(runUsage, t);
  };
  const saveState = async () => {
    state.usageByDate[date] = usage;
    pruneState(state, date, env.STATE_RETENTION_DAYS);
    await storage.putText(STORAGE_KEYS.state, json(StateSchema.parse(state)));
  };

  // 1. トレンド（失敗したら実行全体を失敗にする。前回の正常データが表示され続ける）
  const x = await deps.x();
  let trendsRes;
  try {
    trendsRes = await x.trends(env.X_WOEID, env.X_MAX_TRENDS, signal());
  } finally {
    // 失敗した応答も課金され得るため、リクエストとして数える
    count({ trendRequests: 1 });
  }
  const { location } = trendsRes;
  if (env.X_EXPECTED_COUNTRY_CODE && location.countryCode !== env.X_EXPECTED_COUNTRY_CODE) {
    await saveState();
    throw new Error(`trend location country is ${location.countryCode ?? "unknown"}, expected ${env.X_EXPECTED_COUNTRY_CODE} (check X_WOEID)`);
  }
  // 同名のトレンドは 1 つにする
  const seenNames = new Set<string>();
  const fromTrends = trendsRes.trends.filter((t) => !seenNames.has(t.name) && seenNames.add(t.name)).slice(0, env.X_MAX_TRENDS);
  log("trends fetched", { count: fromTrends.length, location: location.name });
  // 設定したキーワードの検索（技術分野など。トレンドと同じ名前は重複させない）
  const fromKeywords = interests.searchKeywords.filter((k) => !seenNames.has(k) && seenNames.add(k)).map((name) => ({ name, tweetCount: null, keyword: true }));
  const rawTrends: Array<{ name: string; tweetCount: number | null; keyword?: boolean }> = [...fromTrends, ...fromKeywords];

  // 2. 代表投稿（順に取得。1 日の投稿読み取り上限・実行時間の上限を守る。一部失敗は許容）
  let failedPosts = 0;
  const trends: Trend[] = [];
  for (const [i, t] of rawTrends.entries()) {
    const id = trendId(date, t.name);
    const matches = keywordMatches(t.name, interests);
    const base: Trend = {
      id,
      rank: i + 1,
      name: t.name,
      tweetCount: t.tweetCount,
      category: "other",
      ...(t.keyword ? { source: "keyword" as const } : {}),
      ...(matches.length ? { interestMatches: matches.map((m) => ({ theme: m.themeLabel, keyword: m.keyword })) } : {}),
      posts: [],
    };
    if (usage.xPostReads + env.X_POSTS_PER_TREND > env.X_MAX_POST_READS_PER_DAY) {
      trends.push({ ...base, postsError: "1 日の投稿取得の上限に達したため、代表投稿を取得していません" });
      continue;
    }
    if (Date.now() > deadline) {
      trends.push({ ...base, postsError: "実行時間の上限に達したため、代表投稿を取得していません" });
      continue;
    }
    try {
      const res = await x.searchRecent(searchQuery(t.name), env.X_POSTS_PER_TREND, signal());
      count({ requests: 1, posts: res.postCount, users: res.userCount });
      trends.push({ ...base, posts: res.posts });
    } catch (e) {
      count({ requests: 1 });
      failedPosts++;
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      log("post search failed", { rank: i + 1, error });
      trends.push({ ...base, postsError: "代表投稿を取得できませんでした" });
    }
  }

  // 3. 評価・まとめ。前提が同じならキャッシュを使う。AI に送るのは代表投稿のあるトレンドだけ（1 日の上限あり）
  const info = deps.assessor?.info ?? RULES;
  const keyOf = (t: Trend) => assessmentKey(t.name, t.posts, interests, info);
  const cached = (t: Trend) => {
    const c = state.assessments[t.id];
    return c && c.key === keyOf(t) ? c.assessment : undefined;
  };
  if (deps.assessor) {
    const remaining = Math.max(0, env.MAX_AI_TRENDS_PER_DAY - usage.aiTrends);
    const targets = trends.filter((t) => t.posts.length > 0 && !cached(t)).slice(0, remaining);
    const labels = interests.themes.map((t) => t.label);
    for (let i = 0; i < targets.length; i += env.AI_BATCH_SIZE) {
      if (Date.now() > deadline) {
        log("runtime limit reached; stop assessing");
        break;
      }
      const chunk = targets.slice(i, i + env.AI_BATCH_SIZE);
      for (const u of [usage, runUsage]) {
        u.aiCalls++;
        u.aiTrends += chunk.length;
      }
      const add = (t: { inputTokens: number; outputTokens: number }) => {
        for (const u of [usage, runUsage]) {
          u.inputTokens += t.inputTokens;
          u.outputTokens += t.outputTokens;
        }
      };
      try {
        const res = await deps.assessor.assess(
          chunk.map((t) => ({ trendId: t.id, name: t.name, tweetCount: t.tweetCount, posts: t.posts.map((p) => p.text) })),
          labels,
          signal(),
        );
        add(res.usage);
        const { accepted, rejected } = parseAssessments(res.raw, new Set(chunk.map((t) => t.id)));
        if (rejected.length) log("AI output partly rejected", { rejected: rejected.slice(0, 5) });
        const at = new Date().toISOString();
        for (const t of chunk) {
          const a = accepted.get(t.id);
          if (!a) continue;
          state.assessments[t.id] = {
            date,
            key: keyOf(t),
            assessment: { category: a.category, summary: a.summary, relevanceScore: a.relevanceScore, reason: a.reason, assessor: deps.assessor.info, assessedAt: at },
          };
        }
        log("AI assessed", { requested: chunk.length, accepted: accepted.size, usage: res.usage });
      } catch (e) {
        if (e instanceof AssessRejected) add(e.usage);
        log("AI assessment failed; skipped", { requested: chunk.length, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  // 3b. 同じ出来事のトレンドのまとまり（その日の代表投稿のあるトレンドをまとめて 1 回だけ AI に送る。前提が同じなら再送しない）
  const groups = deps.assessor ? await groupTrends(deps.assessor, trends, state, date, usage, runUsage, env, deadline, signal, log) : [];

  // 評価結果・使用量を先に保存（後続が失敗しても再実行で再評価・再課金を増やさない）
  await saveState();

  const at = now.toISOString();
  const groupOf = new Map<string, string>();
  for (const g of groups) {
    const members = trends.filter((t) => g.includes(t.id));
    const primary = members.reduce((a, b) => (b.rank < a.rank ? b : a));
    for (const m of members) groupOf.set(m.id, primary.id);
  }

  // 過去の日次データ（トレンド名・順位・AI のまとめ）から経緯を計算する。読めない日は飛ばす
  const prev = await readJson(storage, STORAGE_KEYS.index, DigestIndexSchema).catch(() => null);
  const past: DailyReport[] = [];
  for (const d of prev?.dates ?? []) {
    if (d.date >= date || d.date < addDays(date, -HISTORY_LOOKBACK_DAYS)) continue;
    try {
      const r = await readJson(storage, STORAGE_KEYS.report(d.date), DailyReportSchema);
      if (r) past.push(r);
    } catch (e) {
      log("could not read an older report for history", { date: d.date, error: e instanceof Error ? e.message : String(e) });
    }
  }
  // 経緯は X のトレンドだけ（キーワード検索の項目は毎日載るため比べない）
  const { histories, historyDays } = buildHistories(
    date,
    trends.filter((t) => t.source !== "keyword"),
    past,
  );

  const finished: Trend[] = trends.map((t) => {
    const assessment = cached(t) ?? ruleAssessment(t.name, interests, at);
    const groupId = groupOf.get(t.id);
    return { ...t, category: assessment.category, assessment, ...(groupId ? { groupId } : {}), history: histories.get(t.id) };
  });

  // 4. 日次データを保存し、読み戻して検証
  const status = failedPosts === 0 ? "ok" : "partial";
  const report: DailyReport = DailyReportSchema.parse({
    schemaVersion: 3,
    date,
    generatedAt: new Date().toISOString(),
    status,
    location: { woeid: location.woeid, name: location.name },
    trends: finished,
    interests: interests.themes.map((t) => t.label),
    minRelevanceScore: env.MIN_RELEVANCE_SCORE,
    postsRemoved: false,
    historyDays,
    stats: { usage: runUsage },
  });
  const reportKey = STORAGE_KEYS.report(date);
  await storage.putText(reportKey, json(report));
  const verify = await readJson(storage, reportKey, DailyReportSchema);
  if (!verify || verify.trends.length !== report.trends.length) throw new Error("report verification failed");

  // 5. latest 参照（index）を更新（旧形式の index は引き継がない）
  const dates = (prev?.dates ?? []).filter((d) => d.date !== date);
  dates.push({ date, trendCount: finished.length, status, generatedAt: report.generatedAt });
  dates.sort((a, b) => b.date.localeCompare(a.date));
  const index: DigestIndex = DigestIndexSchema.parse({ schemaVersion: 3, latestDate: dates[0]!.date, lastSuccessAt: report.generatedAt, dates });
  await storage.putText(STORAGE_KEYS.index, json(index));

  // 6. 過去の日のデータから投稿本文・投稿者を消す（X 上の削除・変更に追随するため、本文を持つのは最新の日だけ）
  for (const d of dates) {
    if (d.date === date) continue;
    try {
      const old = await readJson(storage, STORAGE_KEYS.report(d.date), DailyReportSchema);
      if (!old || old.postsRemoved) continue;
      const stripped = { ...old, postsRemoved: true, trends: old.trends.map((t) => ({ ...t, posts: [] })) };
      await storage.putText(STORAGE_KEYS.report(d.date), json(DailyReportSchema.parse(stripped)));
      log("posts removed from an older report", { date: d.date });
    } catch (e) {
      log("could not remove posts from an older report", { date: d.date, error: e instanceof Error ? e.message : String(e) });
    }
  }

  log("run completed", { date, status, trends: finished.length, usage: runUsage });
  return { status, date, trends: finished.length, usage: runUsage };
}

/**
 * 同じ出来事についてのトレンドの組を AI に判断させる（AI の送信上限の範囲で 1 日 1 回。前提が同じなら前回の結果を使う）。
 * 失敗したら組なし（各トレンドを単独で表示）。結果は parseGroups で検証する。
 */
async function groupTrends(
  assessor: Assessor,
  trends: Trend[],
  state: State,
  date: string,
  usage: Usage,
  runUsage: Usage,
  env: BatchEnv,
  deadline: number,
  signal: () => AbortSignal,
  log: NonNullable<RunDeps["log"]>,
): Promise<string[][]> {
  // キーワード検索の項目は毎日載るため、トレンドどうしだけを組にする
  const targets = trends.filter((t) => t.posts.length > 0 && t.source !== "keyword");
  if (targets.length < 2) return [];
  const key = createHash("sha256")
    .update(
      [
        targets.map((t) => `${t.id}:${t.posts.slice(0, GROUP_POSTS_PER_TREND).map((p) => p.id).join(",")}`).join(";"),
        assessor.info.provider,
        assessor.info.model ?? "",
        GROUP_PROMPT_VERSION,
      ].join("\n"),
    )
    .digest("hex")
    .slice(0, 24);
  const cached = state.groupings?.[date];
  if (cached?.key === key) return cached.groups;
  if (usage.aiTrends + targets.length > env.MAX_AI_TRENDS_PER_DAY) {
    log("AI daily limit reached; skip grouping");
    return [];
  }
  if (Date.now() > deadline) return [];
  for (const u of [usage, runUsage]) {
    u.aiCalls++;
    u.aiTrends += targets.length;
  }
  const add = (t: { inputTokens: number; outputTokens: number }) => {
    for (const u of [usage, runUsage]) {
      u.inputTokens += t.inputTokens;
      u.outputTokens += t.outputTokens;
    }
  };
  try {
    const res = await assessor.group(
      targets.map((t) => ({ trendId: t.id, name: t.name, posts: t.posts.slice(0, GROUP_POSTS_PER_TREND).map((p) => p.text) })),
      signal(),
    );
    add(res.usage);
    const { groups, rejected } = parseGroups(res.raw, new Set(targets.map((t) => t.id)));
    if (rejected.length) log("AI grouping partly rejected", { rejected: rejected.slice(0, 5) });
    state.groupings = { ...state.groupings, [date]: { key, groups } };
    log("AI grouped", { trends: targets.length, groups: groups.length, usage: res.usage });
    return groups;
  } catch (e) {
    if (e instanceof AssessRejected) add(e.usage);
    log("AI grouping failed; skipped", { error: e instanceof Error ? e.message : String(e) });
    return [];
  }
}

function pruneState(state: State, date: string, retentionDays: number) {
  const cutoff = addDays(date, -retentionDays);
  for (const [id, c] of Object.entries(state.assessments)) if (c.date < cutoff) delete state.assessments[id];
  for (const d of Object.keys(state.groupings ?? {})) if (d < cutoff) delete state.groupings![d];
  for (const d of Object.keys(state.usageByDate)) if (d < cutoff) delete state.usageByDate[d];
}
