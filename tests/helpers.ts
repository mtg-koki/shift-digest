import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AssessInput, Assessor, GroupInput } from "../src/batch/assess";
import { InterestsFileSchema, loadBatchEnv } from "../src/batch/config";
import type { XClient, XSearchResult, XTrend, XTrendsResult } from "../src/batch/x/client";
import type { Post } from "../src/shared/schema";
import { FsStorage, type Storage } from "../src/shared/storage";

export function tmpStorage(): { dir: string; storage: FsStorage } {
  const dir = mkdtempSync(path.join(tmpdir(), "digest-test-"));
  return { dir, storage: new FsStorage(dir) };
}

export const env = loadBatchEnv({ X_WOEID: "1", X_EXPECTED_COUNTRY_CODE: "JP" });

export const interests = InterestsFileSchema.parse({
  themes: [
    { id: "ai-agents", label: "AIエージェント", keywords: ["エージェント", "agent"] },
    { id: "ai-policy", label: "AI規制・著作権・制度", keywords: ["規制", "著作権"] },
  ],
});

export function post(n: number, opts: Partial<Post> = {}): Post {
  return {
    id: String(1_000_000 + n),
    text: `投稿本文${n} #タグ${n}`,
    createdAt: "2026-11-20T21:00:00.000Z",
    author: { id: String(500 + n), name: `ユーザー${n}`, username: `user_${n}`, profileImageUrl: "https://pbs.twimg.com/profile_images/1/a_normal.jpg" },
    ...opts,
  };
}

/**
 * 偽の X。trends は返すトレンド、posts はトレンド名ごとの投稿（Error を入れるとその検索は失敗）。
 * 呼ばれた検索クエリを記録する
 */
export class FakeX implements XClient {
  queries: string[] = [];
  trendCalls = 0;
  constructor(
    private readonly list: XTrend[] | Error,
    private readonly posts: Record<string, Post[] | Error> = {},
    private readonly countryCode: string | null = "JP",
  ) {}
  async trends(woeid: number, max: number): Promise<XTrendsResult> {
    this.trendCalls++;
    if (this.list instanceof Error) throw this.list;
    return { trends: this.list.slice(0, max), location: { woeid, name: "Japan", countryCode: this.countryCode } };
  }
  async searchRecent(query: string): Promise<XSearchResult> {
    this.queries.push(query);
    const name = query.replace(/ lang:ja -is:retweet$/, "").replace(/^"|"$/g, "");
    const v = this.posts[name] ?? [];
    if (v instanceof Error) throw v;
    return { posts: v, postCount: v.length, userCount: new Set(v.map((p) => p.author.id)).size };
  }
}

export const trends = (...names: string[]): XTrend[] => names.map((name, i) => ({ name, tweetCount: i === 0 ? 12000 : null }));

/** 呼び出しと入力を記録する偽 AI 評価器 */
export class FakeAssessor implements Assessor {
  readonly info = { provider: "bedrock" as const, model: "test-model" };
  calls: AssessInput[][] = [];
  groupCalls: GroupInput[][] = [];
  constructor(
    private readonly output: (items: AssessInput[]) => unknown = defaultOutput,
    private readonly groupOutput: (items: GroupInput[]) => unknown = () => ({ groups: [] }),
  ) {}
  async assess(items: AssessInput[]) {
    this.calls.push(items);
    return { raw: this.output(items), usage: { inputTokens: 100, outputTokens: 50 } };
  }
  async group(items: GroupInput[]) {
    this.groupCalls.push(items);
    return { raw: this.groupOutput(items), usage: { inputTokens: 40, outputTokens: 10 } };
  }
  get sentIds(): string[] {
    return this.calls.flat().map((i) => i.trendId);
  }
}

export function defaultOutput(items: AssessInput[]) {
  return {
    trends: items.map((i) => ({ trendId: i.trendId, category: "ai", summary: `${i.name} についての投稿が多い`, relevanceScore: 80, reason: "関心テーマに関係する話題のため" })),
  };
}

/** 指定キーへの書き込みだけ失敗させる */
export class FailingWriteStorage implements Storage {
  constructor(
    private readonly inner: Storage,
    private readonly failKey: (k: string) => boolean,
  ) {}
  getText(k: string) {
    return this.inner.getText(k);
  }
  async putText(k: string, t: string) {
    if (this.failKey(k)) throw new Error(`simulated write failure: ${k}`);
    return this.inner.putText(k, t);
  }
  tryLock(k: string, ttl: number) {
    return this.inner.tryLock(k, ttl);
  }
}
