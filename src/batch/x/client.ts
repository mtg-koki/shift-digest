import { z } from "zod";
import type { Post } from "../../shared/schema";
import { safeFetch, type SafeFetchOptions } from "../net";

/**
 * X API v2（app-only の Bearer Token）。読み取りだけを行う。
 * - トレンド: GET /2/trends/by/woeid/{woeid}
 * - 代表投稿: GET /2/tweets/search/recent（作者情報を展開）
 * 応答は信頼できない入力として zod で検証する。画像（メディア）は要求しない。
 * 料金は「返されたリソース数」に応じてかかるため、件数を数えて返す。
 */
export const X_API_BASE = "https://api.x.com";

export interface XTrend {
  name: string;
  tweetCount: number | null;
}

export interface XTrendsResult {
  trends: XTrend[];
  location: { woeid: number; name: string; countryCode: string | null };
}

export interface XSearchResult {
  posts: Post[];
  /** 応答に含まれた投稿数・ユーザー数（課金の対象） */
  postCount: number;
  userCount: number;
}

export interface XClient {
  trends(woeid: number, max: number, signal: AbortSignal): Promise<XTrendsResult>;
  searchRecent(query: string, maxResults: number, signal: AbortSignal): Promise<XSearchResult>;
}

const TrendsResponseSchema = z.object({
  data: z
    .array(z.object({ trend_name: z.string().min(1).max(300), tweet_count: z.number().int().nonnegative().optional() }))
    .default([]),
  meta: z
    .object({
      location: z
        .object({ woeid: z.number().int(), name: z.string().max(100), country_code: z.string().max(10).optional() })
        .optional(),
    })
    .optional(),
});

const SearchResponseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().regex(/^\d{1,25}$/),
        text: z.string(),
        author_id: z.string().regex(/^\d{1,25}$/).optional(),
        created_at: z.string().optional(),
        note_tweet: z.object({ text: z.string() }).optional(),
      }),
    )
    .default([]),
  includes: z
    .object({
      users: z
        .array(
          z.object({
            id: z.string().regex(/^\d{1,25}$/),
            name: z.string(),
            username: z.string().regex(/^[A-Za-z0-9_]{1,50}$/),
            profile_image_url: z.string().optional(),
          }),
        )
        .default([]),
    })
    .optional(),
});

/** アイコンの URL は X の画像配信（https://pbs.twimg.com）だけを受け付ける */
export function safeProfileImageUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname === "pbs.twimg.com" && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

function isoOrNull(v: string | undefined): string | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** 検索応答を画面用の投稿に変換する。作者が分からない投稿は表示要件を満たせないため除く */
export function toPosts(raw: unknown): XSearchResult {
  const res = SearchResponseSchema.parse(raw);
  const users = new Map((res.includes?.users ?? []).map((u) => [u.id, u]));
  const posts: Post[] = [];
  for (const p of res.data) {
    const u = p.author_id ? users.get(p.author_id) : undefined;
    // 長い投稿は text が省略されるため、全文（note_tweet）があればそれを使う（本文は改変しない）
    const text = p.note_tweet?.text ?? p.text;
    if (!u || !text) continue;
    posts.push({
      id: p.id,
      text: text.slice(0, 25_000),
      createdAt: isoOrNull(p.created_at),
      author: { id: u.id, name: u.name.slice(0, 200), username: u.username, profileImageUrl: safeProfileImageUrl(u.profile_image_url) },
    });
  }
  return { posts, postCount: res.data.length, userCount: res.includes?.users.length ?? 0 };
}

/**
 * 代表投稿の検索クエリ。トレンド名を語句として検索し、日本語・リポスト以外に絞る。
 * ハッシュタグはそのまま（#tag は演算子として有効）、それ以外は引用符で囲む。
 */
export function searchQuery(trendName: string): string {
  const name = trendName.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim();
  const term = /^#[^\s#]+$/.test(name) ? name : `"${name}"`;
  // 自己申告型（self-serve）の上限 512 文字に収める
  return `${term} lang:ja -is:retweet`.slice(0, 512);
}

export interface HttpXClientOptions {
  bearerToken: string;
  timeoutMs: number;
  maxBytes: number;
  /** テスト用: safeFetch の差し替え */
  fetchImpl?: typeof safeFetch;
}

export class HttpXClient implements XClient {
  private readonly fetchImpl: typeof safeFetch;

  constructor(private readonly opts: HttpXClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? safeFetch;
  }

  private async getJson(path: string, params: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) throw new Error("aborted");
    const url = `${X_API_BASE}${path}?${new URLSearchParams(params).toString()}`;
    const fetchOpts: SafeFetchOptions = {
      timeoutMs: this.opts.timeoutMs,
      maxBytes: this.opts.maxBytes,
      // 認証ヘッダーを別のホストに送らないよう、リダイレクトは追わない
      maxRedirects: 0,
      userAgent: "shift-digest-personal/0.3",
      accept: "application/json",
      headers: { authorization: `Bearer ${this.opts.bearerToken}` },
    };
    const res = await this.fetchImpl(url, fetchOpts);
    try {
      return JSON.parse(new TextDecoder().decode(res.body));
    } catch {
      throw new Error(`X API returned invalid JSON for ${path.split("/").slice(0, 3).join("/")}`);
    }
  }

  async trends(woeid: number, max: number, signal: AbortSignal): Promise<XTrendsResult> {
    const raw = await this.getJson(`/2/trends/by/woeid/${woeid}`, { max_trends: String(max), "trend.fields": "trend_name,tweet_count" }, signal);
    const res = TrendsResponseSchema.parse(raw);
    const loc = res.meta?.location;
    return {
      trends: res.data.map((t) => ({ name: t.trend_name, tweetCount: t.tweet_count ?? null })),
      location: { woeid: loc?.woeid ?? woeid, name: loc?.name ?? String(woeid), countryCode: loc?.country_code ?? null },
    };
  }

  async searchRecent(query: string, maxResults: number, signal: AbortSignal): Promise<XSearchResult> {
    const raw = await this.getJson(
      "/2/tweets/search/recent",
      {
        query,
        max_results: String(maxResults),
        sort_order: "relevancy",
        "tweet.fields": "created_at,author_id,note_tweet",
        expansions: "author_id",
        "user.fields": "name,username,profile_image_url",
      },
      signal,
    );
    return toPosts(raw);
  }
}
