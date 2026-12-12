import { describe, expect, it } from "vitest";
import { runDaily, trendId, type RunDeps } from "../src/batch/run";
import { DailyReportSchema, DigestIndexSchema, LastRunSchema, StateSchema, STORAGE_KEYS } from "../src/shared/schema";
import type { Storage } from "../src/shared/storage";
import { FailingWriteStorage, FakeAssessor, FakeX, env, interests, post, tmpStorage, trends } from "./helpers";

// 2026-11-21 07:00 JST
const NOW = new Date("2026-11-20T22:00:00.000Z");
const NEXT_DAY = new Date("2026-11-21T22:00:00.000Z");
const DATE = "2026-11-21";
const silent = () => undefined;

async function read<T>(storage: Storage, key: string, schema: { parse: (v: unknown) => T }): Promise<T | null> {
  const t = await storage.getText(key);
  return t === null ? null : schema.parse(JSON.parse(t));
}

function deps(storage: Storage, x: FakeX, over: Partial<RunDeps> = {}): RunDeps {
  return { storage, x: async () => x, assessor: new FakeAssessor(), interests, env, now: () => NOW, log: silent, ...over };
}

describe("runDaily (X trends)", () => {
  it("fetches trends and representative posts, summarizes them with AI, and writes the report and index", async () => {
    const { storage } = tmpStorage();
    const x = new FakeX(trends("#AIエージェント", "週末の天気"), { "#AIエージェント": [post(1), post(2)], 週末の天気: [post(3)] });
    const ai = new FakeAssessor();
    const out = await runDaily(deps(storage, x, { assessor: ai }));
    expect(out).toMatchObject({ status: "ok", date: DATE, trends: 2 });
    expect(x.queries).toEqual(["#AIエージェント lang:ja -is:retweet", '"週末の天気" lang:ja -is:retweet']);

    const report = (await read(storage, STORAGE_KEYS.report(DATE), DailyReportSchema))!;
    expect(report.trends.map((t) => [t.rank, t.name, t.posts.length])).toEqual([
      [1, "#AIエージェント", 2],
      [2, "週末の天気", 1],
    ]);
    const first = report.trends[0]!;
    expect(first.id).toBe(trendId(DATE, "#AIエージェント"));
    expect(first.assessment).toMatchObject({ category: "ai", summary: "#AIエージェント についての投稿が多い", assessor: { provider: "bedrock" } });
    expect(first.category).toBe("ai");
    expect(first.interestMatches).toEqual([{ theme: "AIエージェント", keyword: "エージェント" }]);
    // 投稿本文は原文のまま保存し、投稿者の表示に必要な項目を持つ
    expect(first.posts[0]).toEqual(post(1));

    // AI に渡すのはトレンド ID・名前・投稿数・投稿本文だけ（投稿 ID・投稿者・URL は渡さない）
    expect(Object.keys(ai.calls[0]![0]!).sort()).toEqual(["name", "posts", "trendId", "tweetCount"]);
    expect(JSON.stringify(ai.calls)).not.toMatch(/user_1|1000001|https:/);

    // 使用量と推定費用（トレンド 1 回 $0.01 + 投稿 3 件 × $0.005 + ユーザー 3 件 × $0.01）
    expect(report.stats.usage).toMatchObject({ xRequests: 3, xTrendRequests: 1, xPostReads: 3, xUserReads: 3, xEstimatedUsd: 0.055, aiCalls: 1, aiTrends: 2 });
    expect((await read(storage, STORAGE_KEYS.index, DigestIndexSchema))!).toMatchObject({ latestDate: DATE, dates: [{ date: DATE, trendCount: 2 }] });
    expect((await read(storage, STORAGE_KEYS.lastRun, LastRunSchema))!).toMatchObject({ status: "ok", usage: { xPostReads: 3 } });
  });

  it("fails (and keeps the previous data) when the trend request fails, the WOEID is missing, or the location is unexpected", async () => {
    const { storage } = tmpStorage();
    expect(await runDaily(deps(storage, new FakeX(trends("a"), { a: [post(1)] })))).toMatchObject({ status: "ok" });

    const failed = await runDaily(deps(storage, new FakeX(new Error("HTTP 429")), { now: () => NEXT_DAY }));
    expect(failed).toMatchObject({ status: "failed", reason: "HTTP 429" });
    expect((await read(storage, STORAGE_KEYS.index, DigestIndexSchema))!.latestDate).toBe(DATE);
    expect((await read(storage, STORAGE_KEYS.lastRun, LastRunSchema))!).toMatchObject({ status: "failed", usage: { xTrendRequests: 1 } });

    const noWoeid = await runDaily(deps(storage, new FakeX(trends("a")), { env: { ...env, X_WOEID: undefined }, now: () => NEXT_DAY }));
    expect(noWoeid).toMatchObject({ status: "failed", reason: "X_WOEID is not configured" });

    const wrongPlace = await runDaily(deps(storage, new FakeX(trends("a"), {}, "US"), { now: () => NEXT_DAY }));
    expect(wrongPlace).toMatchObject({ status: "failed" });
    expect((await read(storage, STORAGE_KEYS.index, DigestIndexSchema))!.latestDate).toBe(DATE);
  });

  it("fails clearly when the X client cannot be created (e.g. token not configured)", async () => {
    const { storage } = tmpStorage();
    const out = await runDaily({ ...deps(storage, new FakeX([])), x: async () => Promise.reject(new Error("X bearer token is not configured")) });
    expect(out).toMatchObject({ status: "failed", reason: "X bearer token is not configured" });
  });

  it("is partial when some post searches fail; those trends are listed without posts and not sent to AI", async () => {
    const { storage } = tmpStorage();
    const ai = new FakeAssessor();
    const out = await runDaily(deps(storage, new FakeX(trends("a", "b"), { a: new Error("HTTP 503"), b: [post(1)] }), { assessor: ai }));
    expect(out).toMatchObject({ status: "partial", trends: 2 });
    const report = (await read(storage, STORAGE_KEYS.report(DATE), DailyReportSchema))!;
    expect(report.trends[0]).toMatchObject({ name: "a", posts: [], postsError: "代表投稿を取得できませんでした", assessment: { assessor: { provider: "rules" }, summary: null } });
    expect(ai.calls.flat().map((i) => i.name)).toEqual(["b"]);
  });

  it("stops searching posts at the daily post-read cap (including re-runs)", async () => {
    const { storage } = tmpStorage();
    const many = Array.from({ length: 10 }, (_, i) => post(i));
    const x = new FakeX(trends("a", "b", "c"), { a: many, b: many, c: many });
    const capped = { ...env, X_POSTS_PER_TREND: 10, X_MAX_POST_READS_PER_DAY: 20 };
    await runDaily(deps(storage, x, { env: capped }));
    expect(x.queries).toHaveLength(2);
    const report = (await read(storage, STORAGE_KEYS.report(DATE), DailyReportSchema))!;
    expect(report.trends[2]!.postsError).toMatch(/上限/);
    expect(report.status).toBe("ok");

    // 同じ日の再実行は、すでに上限に達しているので検索しない
    const x2 = new FakeX(trends("a", "b", "c"), { a: many, b: many, c: many });
    await runDaily(deps(storage, x2, { env: capped }));
    expect(x2.queries).toHaveLength(0);
    expect((await read(storage, STORAGE_KEYS.state, StateSchema))!.usageByDate[DATE]!.xPostReads).toBe(20);
  });

  it("caps AI trends per day and reuses cached assessments when the premise is unchanged", async () => {
    const { storage } = tmpStorage();
    const names = ["a", "b", "c", "d"];
    const posts = Object.fromEntries(names.map((n, i) => [n, [post(i)]]));
    const ai = new FakeAssessor();
    await runDaily(deps(storage, new FakeX(trends(...names), posts), { assessor: ai, env: { ...env, MAX_AI_TRENDS_PER_DAY: 3, AI_BATCH_SIZE: 2 } }));
    expect(ai.calls.map((c) => c.length)).toEqual([2, 1]);

    // 同じ日に同じ前提で再実行: 評価済みは送らない。残りの 1 件は日次上限のため送らない
    const ai2 = new FakeAssessor();
    await runDaily(deps(storage, new FakeX(trends(...names), posts), { assessor: ai2, env: { ...env, MAX_AI_TRENDS_PER_DAY: 3 } }));
    expect(ai2.calls).toHaveLength(0);
    const report = (await read(storage, STORAGE_KEYS.report(DATE), DailyReportSchema))!;
    expect(report.trends.map((t) => t.assessment!.assessor.provider)).toEqual(["bedrock", "bedrock", "bedrock", "rules"]);

    // 代表投稿が変われば再評価する
    const ai3 = new FakeAssessor();
    await runDaily(deps(storage, new FakeX(trends("a"), { a: [post(99)] }), { assessor: ai3, env: { ...env, MAX_AI_TRENDS_PER_DAY: 10 } }));
    expect(ai3.calls.flat().map((i) => i.name)).toEqual(["a"]);
  });

  it("rejects AI output with unknown/duplicate IDs, bad scores, URLs, @usernames or extra keys", async () => {
    const { storage } = tmpStorage();
    const ai = new FakeAssessor((items) => ({
      trends: [
        { trendId: items[0]!.trendId, category: "ai", summary: "詳しくは https://evil.example を参照", relevanceScore: 90, reason: "理由" },
        { trendId: items[1]!.trendId, category: "ai", summary: "まとめ", relevanceScore: 101, reason: "理由" },
        { trendId: items[2]!.trendId, category: "ai", summary: "@someone が話題", relevanceScore: 50, reason: "理由" },
        { trendId: items[3]!.trendId, category: "ai", summary: "まとめ", relevanceScore: 50, reason: "理由", url: "https://x" },
        { trendId: items[4]!.trendId, category: "ai", summary: "まとめ", relevanceScore: 50, reason: "理由" },
        { trendId: items[4]!.trendId, category: "ai", summary: "まとめ2", relevanceScore: 60, reason: "理由" },
        { trendId: "0000000000000000", category: "ai", summary: "まとめ", relevanceScore: 50, reason: "理由" },
        { trendId: items[5]!.trendId, category: "ai", summary: "正常なまとめ", relevanceScore: 40, reason: "理由" },
      ],
    }));
    const names = ["a", "b", "c", "d", "e", "f"];
    await runDaily(deps(storage, new FakeX(trends(...names), Object.fromEntries(names.map((n, i) => [n, [post(i)]]))), { assessor: ai, env: { ...env, AI_BATCH_SIZE: 10, X_MAX_TRENDS: 10 } }));
    const report = (await read(storage, STORAGE_KEYS.report(DATE), DailyReportSchema))!;
    expect(report.trends.map((t) => t.assessment!.summary)).toEqual([null, null, null, null, null, "正常なまとめ"]);
  });

  it("continues when an AI call fails; trends are listed with keyword-only assessment", async () => {
    const { storage } = tmpStorage();
    const ai = new FakeAssessor(() => {
      throw new Error("throttled");
    });
    const out = await runDaily(deps(storage, new FakeX(trends("AI規制の議論"), { AI規制の議論: [post(1)] }), { assessor: ai }));
    expect(out.status).toBe("ok");
    const t = (await read(storage, STORAGE_KEYS.report(DATE), DailyReportSchema))!.trends[0]!;
    expect(t.assessment).toMatchObject({ category: "other", summary: null, relevanceScore: 60, assessor: { provider: "rules" } });
  });

  it("without AI: no summaries, keyword matches only", async () => {
    const { storage } = tmpStorage();
    await runDaily(deps(storage, new FakeX(trends("エージェント", "天気"), { エージェント: [post(1)] }), { assessor: null }));
    const report = (await read(storage, STORAGE_KEYS.report(DATE), DailyReportSchema))!;
    expect(report.trends.map((t) => [t.assessment!.summary, t.assessment!.relevanceScore])).toEqual([
      [null, 60],
      [null, 0],
    ]);
    expect(report.stats.usage.aiCalls).toBe(0);
  });

  it("removes post text and authors from older days' reports after a new day's run", async () => {
    const { storage } = tmpStorage();
    await runDaily(deps(storage, new FakeX(trends("a"), { a: [post(1)] })));
    await runDaily(deps(storage, new FakeX(trends("b"), { b: [post(2)] }), { now: () => NEXT_DAY }));
    const old = (await read(storage, STORAGE_KEYS.report(DATE), DailyReportSchema))!;
    expect(old.postsRemoved).toBe(true);
    expect(old.trends[0]!.posts).toEqual([]);
    expect(JSON.stringify(old)).not.toMatch(/投稿本文|user_1/);
    // まとめ・トレンド名は残る
    expect(old.trends[0]).toMatchObject({ name: "a", assessment: { summary: "a についての投稿が多い" } });
    const latest = (await read(storage, STORAGE_KEYS.report("2026-11-22"), DailyReportSchema))!;
    expect(latest.trends[0]!.posts).toHaveLength(1);
    expect((await read(storage, STORAGE_KEYS.index, DigestIndexSchema))!.dates.map((d) => d.date)).toEqual(["2026-11-22", DATE]);
  });

  it("de-duplicates trend names and keeps today's index entry unique on re-runs", async () => {
    const { storage } = tmpStorage();
    await runDaily(deps(storage, new FakeX(trends("a", "a", "b"), { a: [post(1)], b: [post(2)] })));
    await runDaily(deps(storage, new FakeX(trends("a", "b"), { a: [post(1)], b: [post(2)] })));
    expect((await read(storage, STORAGE_KEYS.report(DATE), DailyReportSchema))!.trends.map((t) => t.name)).toEqual(["a", "b"]);
    expect((await read(storage, STORAGE_KEYS.index, DigestIndexSchema))!.dates).toHaveLength(1);
  });

  it("adds configured search keywords after the trends (no duplicates with trend names) and respects the daily post-read cap", async () => {
    const { storage } = tmpStorage();
    const kw = { ...interests, searchKeywords: ["Claude", "a", "クラウド"] };
    const x = new FakeX(trends("a"), { a: [post(1)], Claude: [post(2)], クラウド: [post(3)] });
    const ai = new FakeAssessor();
    expect(await runDaily(deps(storage, x, { interests: kw, assessor: ai }))).toMatchObject({ status: "ok", trends: 3 });
    expect(x.queries).toEqual(['"a" lang:ja -is:retweet', '"Claude" lang:ja -is:retweet', '"クラウド" lang:ja -is:retweet']);
    const report = (await read(storage, STORAGE_KEYS.report(DATE), DailyReportSchema))!;
    expect(report.trends.map((t) => [t.rank, t.name, t.source ?? "trend", t.tweetCount])).toEqual([
      [1, "a", "trend", 12000],
      [2, "Claude", "keyword", null],
      [3, "クラウド", "keyword", null],
    ]);
    // キーワードの話題も AI でまとめる（渡す項目はトレンドと同じ）
    expect(ai.sentIds).toEqual(report.trends.map((t) => t.id));

    // 上限に達したら、キーワードの検索もしない
    const { storage: s2 } = tmpStorage();
    const x2 = new FakeX(trends("a"), { a: [post(1)] });
    const capped = { ...env, X_MAX_POST_READS_PER_DAY: env.X_POSTS_PER_TREND };
    await runDaily(deps(s2, x2, { interests: kw, env: capped }));
    expect(x2.queries).toEqual(['"a" lang:ja -is:retweet']);
    const r2 = (await read(s2, STORAGE_KEYS.report(DATE), DailyReportSchema))!;
    expect(r2.trends.filter((t) => t.source === "keyword").every((t) => t.posts.length === 0 && !!t.postsError)).toBe(true);
  });

  it("does not update the index when the report write fails", async () => {
    const { storage } = tmpStorage();
    await runDaily(deps(storage, new FakeX(trends("a"), { a: [post(1)] })));
    const failing = new FailingWriteStorage(storage, (k) => k === STORAGE_KEYS.report("2026-11-22"));
    const out = await runDaily(deps(failing, new FakeX(trends("b"), { b: [post(2)] }), { now: () => NEXT_DAY }));
    expect(out.status).toBe("failed");
    expect((await read(storage, STORAGE_KEYS.index, DigestIndexSchema))!.latestDate).toBe(DATE);
  });

  it("skips when another run holds the lock", async () => {
    const { storage } = tmpStorage();
    const lock = await storage.tryLock(STORAGE_KEYS.lock, 60);
    const x = new FakeX(trends("a"));
    expect(await runDaily(deps(storage, x))).toMatchObject({ status: "skipped" });
    expect(x.trendCalls).toBe(0);
    await lock!.release();
  });
});
