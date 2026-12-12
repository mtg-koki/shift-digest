import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DailyReportSchema, DigestIndexSchema, emptyUsage, LastRunSchema, STORAGE_KEYS, type DailyReport, type Trend } from "../src/shared/schema";
import { DigestReader } from "../src/web/data";
import { ArchivePage, PostItem, PostText, SavedPage, StatusPage, TrendsPage } from "../src/web/components/views";
import { emptyFilter, filterFromQuery, filterToQuery, filterTrends, groupTrends, isInterest } from "../src/web/filter";
import { historyLabel } from "../src/shared/history";
import { applyMark, emptyMarks, parseMarks, safeHref } from "../src/web/marks";
import { post, tmpStorage } from "./helpers";

vi.spyOn(console, "error").mockImplementation(() => undefined);

const sampleIndex = readFileSync("sample-data/index.json", "utf8");
const SAMPLE_DATE = JSON.parse(sampleIndex).latestDate as string;
const sampleReport = readFileSync(`sample-data/reports/${SAMPLE_DATE}.json`, "utf8");

const DATE = "2026-11-21";
const html = (el: React.ReactElement) => renderToStaticMarkup(el);
const noFilter = () => undefined;

function trend(n: number, over: Partial<Trend> = {}): Trend {
  return {
    id: n.toString(16).padStart(16, "0"),
    rank: n,
    name: `トレンド${n}`,
    tweetCount: n === 1 ? 152000 : null,
    category: "other",
    posts: [post(n)],
    assessment: { category: "other", summary: null, relevanceScore: 0, reason: "なし", assessor: { provider: "rules", model: null }, assessedAt: "2026-11-20T22:00:00.000Z" },
    ...over,
  };
}

function report(trends: Trend[], over: Partial<DailyReport> = {}): DailyReport {
  return DailyReportSchema.parse({
    schemaVersion: 3,
    date: DATE,
    generatedAt: "2026-11-20T22:01:00.000Z",
    status: "ok",
    location: { woeid: 1, name: "Japan" },
    trends,
    interests: ["AIエージェント"],
    minRelevanceScore: 60,
    postsRemoved: false,
    stats: { usage: emptyUsage() },
    ...over,
  });
}

const aiTrend = trend(1, {
  name: "#AIエージェント",
  category: "ai",
  interestMatches: [{ theme: "AIエージェント", keyword: "エージェント" }],
  assessment: { category: "ai", summary: "新しい AI エージェントの発表についての投稿が多い", relevanceScore: 85, reason: "関心テーマに近い", assessor: { provider: "bedrock", model: "m" }, assessedAt: "2026-11-20T22:00:00.000Z" },
});

async function seeded(r: DailyReport) {
  const { storage } = tmpStorage();
  await storage.putText(STORAGE_KEYS.index, JSON.stringify({ schemaVersion: 3, latestDate: r.date, lastSuccessAt: r.generatedAt, dates: [{ date: r.date, trendCount: r.trends.length, status: r.status, generatedAt: r.generatedAt }] }));
  await storage.putText(STORAGE_KEYS.report(r.date), JSON.stringify(r));
  return storage;
}

const page = (view: Awaited<ReturnType<DigestReader["latest"]>>, marks = emptyMarks(), filter = emptyFilter(), isLatest = true) =>
  html(<TrendsPage view={view} marks={marks} filter={filter} onFilter={noFilter} isLatest={isLatest} />);

describe("web data loading", () => {
  it("sample data matches the schema and is fictional", () => {
    expect(DigestIndexSchema.safeParse(JSON.parse(sampleIndex)).success).toBe(true);
    const r = DailyReportSchema.parse(JSON.parse(sampleReport));
    expect(r.trends.length).toBeGreaterThan(0);
    for (const t of r.trends) expect(t.name).toMatch(/架空/);
    expect(LastRunSchema.safeParse(JSON.parse(readFileSync("sample-data/status/last-run.json", "utf8"))).success).toBe(true);
  });

  it("shows no-data, error (without internals) and corrupt-data states", async () => {
    const { storage } = tmpStorage();
    expect(page(await new DigestReader(storage).latest())).toContain("まだデータがありません");
    expect(html(<ArchivePage view={await new DigestReader(storage).archive()} />)).toContain("まだデータがありません");
    const failing = new DigestReader({
      getText: async () => {
        throw new Error("ECONNREFUSED secret-host.s3.ap-northeast-1.amazonaws.com");
      },
    });
    const out = page(await failing.latest());
    expect(out).toContain("データを取得できませんでした");
    expect(out).not.toContain("secret-host");
    await storage.putText(STORAGE_KEYS.index, "{ broken");
    expect((await new DigestReader(storage).latest()).kind).toBe("no-data");
    await storage.putText(STORAGE_KEYS.report(DATE), "{ broken");
    expect((await new DigestReader(storage).byDate(DATE)).kind).toBe("not-found");
  });

  it("treats the old RSS-format index as no data", async () => {
    const { storage } = tmpStorage();
    await storage.putText(STORAGE_KEYS.index, JSON.stringify({ schemaVersion: 2, latestDate: DATE, lastSuccessAt: "2026-11-20T22:00:00.000Z", dates: [] }));
    expect((await new DigestReader(storage).latest()).kind).toBe("no-data");
  });

  it("returns not-found for unknown or malformed dates", async () => {
    const reader = new DigestReader(await seeded(report([trend(1)])));
    expect((await reader.byDate("2026-01-01")).kind).toBe("not-found");
    expect((await reader.byDate("../index")).kind).toBe("not-found");
    expect((await reader.byDate(DATE)).kind).toBe("ok");
  });
});

describe("trends page", () => {
  it("renders trends with rank, count, AI summary labelled as AI-made, relevance and a link to X search", async () => {
    const out = page(await new DigestReader(await seeded(report([aiTrend, trend(2)]))).latest());
    expect(out).toContain("今日の");
    expect(out).toContain("#AIエージェント");
    expect(out).toContain("15.2万件の投稿");
    expect(out).toContain("AI によるまとめ:");
    expect(out).not.toContain("不正確な場合があります");
    expect(out).toContain("新しい AI エージェントの発表についての投稿が多い");
    expect(out).toContain("関連度 85");
    expect(out).toContain("関心に合いそう（エージェント）");
    expect(out).toContain('href="https://x.com/search?q=%23AI%E3%82%A8%E3%83%BC%E3%82%B8%E3%82%A7%E3%83%B3%E3%83%88&amp;src=trend_click"');
    expect(out).toContain("代表投稿（1件）");
    // 「必読」等の表現を使わない
    expect(out).not.toMatch(/必読/);
  });

  it("lists keyword-search topics in their own section, without a trend rank", async () => {
    const kw = trend(9, { name: "Claude", source: "keyword", tweetCount: null });
    const out = page(await new DigestReader(await seeded(report([aiTrend, kw]))).latest());
    expect(out).toContain("キーワード検索</h3>");
    expect(out).toContain("キーワード（「Claude」）で検索した最近の投稿");
    expect(out).not.toContain('<span class="rank">9.</span>');
    expect(out.indexOf("#AIエージェント")).toBeLessThan(out.indexOf("キーワード検索</h3>"));
  });

  it("does not show AI wording for rule-based trends", async () => {
    const out = page(await new DigestReader(await seeded(report([trend(2)]))).latest());
    expect(out).not.toContain("AI によるまとめ");
    expect(out).not.toContain('class="score"');
  });

  it("meets X display requirements for posts: avatar, name, @username linked to profile, unaltered text, linked timestamp, X logo", () => {
    const out = html(<PostItem p={post(1, { text: "本文 <b>太字</b> #タグ と ＃全角 https://t.co/x" })} />);
    expect(out).toContain('href="https://x.com/user_1"');
    expect(out).toContain("ユーザー1");
    expect(out).toContain("@user_1");
    expect(out).toContain('src="https://pbs.twimg.com/profile_images/1/a_normal.jpg"');
    expect(out).toMatch(/referrerpolicy="no-referrer"/i);
    expect(out).toContain('href="https://x.com/user_1/status/1000001"');
    expect(out).toContain("2026-11-21 06:00");
    expect(out).toContain('aria-label="X"');
    // 本文は HTML として解釈せず、そのまま表示する（タグはエスケープ）
    expect(out).toContain("本文 &lt;b&gt;太字&lt;/b&gt; ");
    expect(out).not.toContain("<b>");
    // ハッシュタグは X の検索にリンクする
    expect(out).toContain('href="https://x.com/search?q=%23%E3%82%BF%E3%82%B0&amp;src=trend_click"');
    expect(out).toContain('href="https://x.com/search?q=%23%E5%85%A8%E8%A7%92&amp;src=trend_click"');
  });

  it("renders a fallback avatar and no image when the image URL is missing", () => {
    const out = html(<PostItem p={post(2, { author: { id: "1", name: "名前", username: "n", profileImageUrl: null } })} />);
    expect(out).not.toContain("<img");
    expect(out).toContain("post-avatar-fallback");
  });

  it("keeps the post text exactly (no trimming or rewriting)", () => {
    expect(html(<PostText text={"  行1\n行2  "} />)).toContain("  行1\n行2  ");
  });

  it("shows partial/postsRemoved notices and a date heading on older days", async () => {
    const r = report([trend(1, { posts: [], postsError: "代表投稿を取得できませんでした" })], { status: "partial", postsRemoved: true });
    const out = page(await new DigestReader(await seeded(r)).byDate(DATE), emptyMarks(), emptyFilter(), false);
    expect(out).toContain(`${DATE} の`);
    expect(out).toContain("一部のトレンドで代表投稿を取得できませんでした");
    expect(out).toContain("最新の日だけ表示");
    expect(out).toContain("代表投稿を取得できませんでした");
    expect(out).not.toContain("代表投稿（");
  });

  it("hides hidden trends and filters by category and interest (no read state)", async () => {
    const view = await new DigestReader(await seeded(report([aiTrend, trend(2), trend(3)]))).latest();
    const marks = applyMark(emptyMarks(), { type: "hide", id: trend(2).id });
    const out = page(view, marks);
    expect(out).not.toContain("トレンド2");
    expect(out).not.toMatch(/既読|未読/);
    if (view.kind !== "ok") throw new Error("expected ok");
    const ts = view.report.trends;
    expect(filterTrends(ts, { ...emptyFilter(), category: "ai" }, marks, 60).map((t) => t.rank)).toEqual([1]);
    expect(filterTrends(ts, { ...emptyFilter(), interestOnly: true }, marks, 60).map((t) => t.rank)).toEqual([1]);
    expect(filterTrends(ts, { ...emptyFilter(), showHidden: true }, marks, 60).map((t) => t.rank)).toEqual([1, 2, 3]);
    expect(page(view, marks, { ...emptyFilter(), category: "finance" })).toContain("条件に合うトレンドはありません");
  });

  it("interest: keyword match, or AI relevance at or above the threshold (rule scores alone do not count)", () => {
    const ai = (score: number) => trend(5, { assessment: { ...aiTrend.assessment!, relevanceScore: score } });
    expect(isInterest(ai(60), 60)).toBe(true);
    expect(isInterest(ai(59), 60)).toBe(false);
    expect(isInterest(trend(6, { assessment: { ...trend(6).assessment!, relevanceScore: 90 } }), 60)).toBe(false);
  });

  it("round-trips filters through the URL (keeping the date) and rejects invalid values", () => {
    const f = { category: "ai" as const, interestOnly: true, showHidden: false };
    expect(filterToQuery(f)).toBe("/?category=ai&interest=1");
    expect(filterToQuery(f, DATE)).toBe(`/?date=${DATE}&category=ai&interest=1`);
    // 以前の unread=1 は無視する
    expect(filterFromQuery(new URLSearchParams("category=ai&interest=1&unread=1"))).toEqual(f);
    expect(filterFromQuery(new URLSearchParams("category=evil&interest=yes"))).toEqual(emptyFilter());
    expect(filterToQuery(emptyFilter())).toBe("/");
  });

  it("labels streaks, returns and first appearances, and shows earlier AI summaries as the history", async () => {
    const h = (over: Partial<NonNullable<Trend["history"]>>) => ({ streakDays: 1, previousDate: null, appearances: 1, timeline: [], ...over });
    expect(historyLabel(DATE, h({ streakDays: 3, previousDate: "2026-11-20", appearances: 3 }), 5)).toBe("3日連続");
    expect(historyLabel(DATE, h({ previousDate: "2026-11-11", appearances: 2 }), 5)).toBe("10日ぶり");
    expect(historyLabel(DATE, h({}), 5)).toBe("初登場");
    // 過去のデータがなければ初登場とは言わない。経緯のない古いデータはラベルなし
    expect(historyLabel(DATE, h({}), 0)).toBeNull();
    expect(historyLabel(DATE, undefined, 5)).toBeNull();

    const t = trend(1, {
      name: "連続",
      history: h({
        streakDays: 2,
        previousDate: "2026-11-20",
        appearances: 3,
        timeline: [
          { date: "2026-11-20", rank: 4, name: "#連続", summary: "前日のまとめ" },
          { date: "2026-11-15", rank: 9, name: "連続", summary: null },
        ],
      }),
    });
    const out = page(await new DigestReader(await seeded(report([t, trend(2, { history: h({}) })], { historyDays: 4 }))).latest());
    expect(out).toContain("2日連続");
    expect(out).toContain("初登場");
    expect(out).toContain("これまでの経緯（過去 30 日で 2日）");
    expect(out).toContain('href="/?date=2026-11-20"');
    expect(out).toContain("前日のまとめ");
    expect(out).toContain("（#連続）");
    expect(out).toContain("まとめなし");
  });

  it("shows trends about the same event inside one card, keeping each trend's link, posts and actions", async () => {
    const g = trend(1).id;
    const ts = [trend(1, { groupId: g }), trend(2), trend(3, { groupId: g, name: "#関連" })];
    expect(groupTrends(ts).map(({ head, members }) => [head.rank, members.map((m) => m.rank)])).toEqual([
      [1, [3]],
      [2, []],
    ]);
    // 代表が絞り込みで外れたら、残ったうちの最初のものが代表になる
    expect(groupTrends([ts[1]!, ts[2]!]).map(({ head }) => head.rank)).toEqual([2, 3]);

    const out = page(await new DigestReader(await seeded(report(ts))).latest());
    expect((out.match(/<article/g) ?? []).length).toBe(2);
    expect(out).toContain("同じ話題のトレンド（AI の判断）");
    expect(out).toContain("ほか 1件");
    expect(out).toContain(`href="https://x.com/search?q=%23%E9%96%A2%E9%80%A3&amp;src=trend_click"`);
    expect((out.match(/代表投稿（1件）/g) ?? []).length).toBe(3);
    expect((out.match(/>非表示</g) ?? []).length).toBe(3);
  });

  it("warns when the latest run failed and previous data is shown", async () => {
    const storage = await seeded(report([trend(1)]));
    await storage.putText(STORAGE_KEYS.lastRun, JSON.stringify({ schemaVersion: 3, at: "2026-11-21T22:00:00.000Z", date: "2026-11-22", status: "failed", message: "HTTP 429" }));
    expect(page(await new DigestReader(storage).latest())).toContain("の更新に失敗したため、前回の正常なデータを表示しています");
  });
});

describe("other pages", () => {
  it("archive lists dates with trend counts", async () => {
    const out = html(<ArchivePage view={await new DigestReader(await seeded(report([trend(1)], { status: "partial" }))).archive()} />);
    expect(out).toContain(`href="/?date=${DATE}"`);
    expect(out).toContain("トレンド 1件");
    expect(out).toContain("一部の代表投稿を取得できず");
  });

  it("status page shows the last run, usage and estimated X API cost", async () => {
    const storage = await seeded(report([trend(1)]));
    const usage = { ...emptyUsage(), xRequests: 6, xTrendRequests: 1, xPostReads: 50, xUserReads: 40, xEstimatedUsd: 0.66, aiCalls: 1, aiTrends: 5, inputTokens: 1234, outputTokens: 321 };
    await storage.putText(STORAGE_KEYS.lastRun, JSON.stringify({ schemaVersion: 3, at: "2026-11-20T22:02:00.000Z", date: DATE, status: "ok", usage }));
    const out = html(<StatusPage view={await new DigestReader(storage).latest()} />);
    expect(out).toContain("成功");
    expect(out).toContain("50件");
    expect(out).toContain("$0.660");
    expect(out).toContain("入力 1,234・出力 321");
    expect(out).toContain("WOEID 1");
  });

  it("saved list comes from local marks; marks are parsed defensively", () => {
    const marks = applyMark(emptyMarks(), { type: "save", id: aiTrend.id, item: { title: "#AIエージェント", url: "https://x.com/search?q=a", sourceName: "X のトレンド", date: DATE } });
    const out = html(<SavedPage marks={marks} />);
    expect(out).toContain("#AIエージェント");
    expect(out).toContain(`href="/?date=${DATE}"`);
    expect(html(<SavedPage marks={emptyMarks()} />)).toContain("保存したトレンドはありません");
    expect(parseMarks("{broken")).toEqual(emptyMarks());
    expect(parseMarks(JSON.stringify({ read: { [aiTrend.id]: "2026-11-21T00:00:00.000Z" }, hidden: { "not-an-id": "x" }, saved: { [aiTrend.id]: { title: "t", url: "javascript:alert(1)", sourceName: "s", date: DATE, savedAt: "2026-11-21T00:00:00.000Z" } } }))).toEqual(emptyMarks());
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("https://x.com/a")).toBe("https://x.com/a");
  });
});
