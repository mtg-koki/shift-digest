import type { AssessorInfo } from "../../shared/schema";

/**
 * AI に渡す情報（これ以外は渡さない）。
 * 投稿 ID・投稿者・URL は渡さない。投稿本文は長さを切って渡す（画面の表示は原文のまま）。
 */
export interface AssessInput {
  trendId: string;
  name: string;
  tweetCount: number | null;
  posts: string[];
}

/** グループ分けに渡す情報（トレンド ID・名前・代表投稿の本文の一部だけ） */
export interface GroupInput {
  trendId: string;
  name: string;
  posts: string[];
}

export interface AssessResult {
  /** 未検証の出力。呼び出し側で parseAssessments により検証する */
  raw: unknown;
  usage: { inputTokens: number; outputTokens: number };
}

export interface Assessor {
  readonly info: AssessorInfo;
  assess(items: AssessInput[], interestLabels: string[], signal: AbortSignal): Promise<AssessResult>;
  /** その日のトレンドのうち、同じ出来事についてのものの組（未検証。parseGroups で検証する） */
  group(items: GroupInput[], signal: AbortSignal): Promise<AssessResult>;
}

/** API 呼び出しは成功したが使える出力がなかった（トークンは消費済み） */
export class AssessRejected extends Error {
  constructor(
    message: string,
    readonly usage: { inputTokens: number; outputTokens: number },
  ) {
    super(message);
  }
}
