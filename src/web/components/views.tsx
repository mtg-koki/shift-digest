"use client";

import Link from "next/link";
import { useMemo, type ReactNode } from "react";
import { formatJst } from "../../shared/date";
import { CATEGORY_DESCRIPTIONS, CATEGORY_IDS, CATEGORY_LABELS, xUrls, type DailyReport, type Post, type Trend, type Usage } from "../../shared/schema";
import type { ArchiveView, ReportView, RunStatus } from "../data";
import { historyLabel } from "../../shared/history";
import { filterTrends, groupTrends, isInterest, type ReaderFilter } from "../filter";
import { safeHref, type MarkAction, type Marks } from "../marks";

/**
 * 画面の URL。静的配信（index.html 1 枚）のため、表示内容はクエリで表す。
 *   /                     今日の X トレンド。&category= &interest=1 &hidden=1 で絞り込み
 *   /?date=YYYY-MM-DD     その日のトレンド（投稿本文は最新の日だけ）
 *   /?view=archive        日別の一覧
 *   /?view=saved          保存したトレンド（この端末のブラウザー内）
 *   /?view=status         取得状態（X API の使用量・推定費用、AI の使用量）
 */
export function pageHref(p: { date?: string | null; view?: "archive" | "saved" | "status" }): string {
  const q = new URLSearchParams();
  if (p.view) q.set("view", p.view);
  if (p.date) q.set("date", p.date);
  const s = q.toString();
  return s ? `/?${s}` : "/";
}

type Act = (a: MarkAction) => void;
const noop: Act = () => undefined;

export function ErrorNotice({ message }: { message: string }) {
  return (
    <p className="notice notice-error" role="alert">
      {message}
    </p>
  );
}

export function StatusBar({ status }: { status: RunStatus }) {
  return (
    <div className="status">
      <span>
        最終正常更新: {status.lastSuccessAt ? <time dateTime={status.lastSuccessAt}>{formatJst(status.lastSuccessAt)}（JST）</time> : "なし"}
      </span>
      {status.latestRunFailed && status.lastRun && (
        <p className="notice notice-warn" role="status">
          {formatJst(status.lastRun.at)} の更新に失敗したため、前回の正常なデータを表示しています。<Link href={pageHref({ view: "status" })}>取得状態</Link>
        </p>
      )}
    </div>
  );
}

/** X のロゴ（X の表示要件: 公式ロゴを見える位置に表示する） */
export function XLogo({ size = 16 }: { size?: number }) {
  return (
    <svg className="x-logo" viewBox="0 0 24 24" width={size} height={size} role="img" aria-label="X">
      <path
        fill="currentColor"
        d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"
      />
    </svg>
  );
}

const ext = { target: "_blank", rel: "noopener noreferrer" } as const;

/** 投稿本文を改変せずに表示し、ハッシュタグだけ X の検索にリンクする（X の表示要件）。HTML は埋め込まない */
export function PostText({ text }: { text: string }) {
  const parts = text.split(/([#＃][\p{L}\p{N}\p{M}_ー]+)/u);
  return (
    <p className="post-text">
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <a key={i} href={safeHref(xUrls.search(p.replace(/^＃/, "#"))) ?? undefined} {...ext}>
            {p}
          </a>
        ) : (
          p
        ),
      )}
    </p>
  );
}

/** 代表投稿 1 件。X の表示要件: アイコン・表示名・@ユーザー名（プロフィールへのリンク）、改変しない本文、投稿日時（投稿へのリンク）、X のロゴ */
export function PostItem({ p }: { p: Post }) {
  const profile = safeHref(xUrls.profile(p.author.username)) ?? undefined;
  const permalink = safeHref(xUrls.post(p.author.username, p.id)) ?? undefined;
  const img = p.author.profileImageUrl ? safeHref(p.author.profileImageUrl) : null;
  return (
    <li className="post">
      <div className="post-head">
        <a href={profile} {...ext} className="post-avatar" aria-hidden="true" tabIndex={-1}>
          {img ? (
            // X の画像配信から直接表示する（バッチでは画像を取得・保存しない）
            <img src={img} alt="" width={36} height={36} loading="lazy" referrerPolicy="no-referrer" />
          ) : (
            <span className="post-avatar-fallback">{p.author.name.slice(0, 1)}</span>
          )}
        </a>
        <a href={profile} {...ext} className="post-author">
          <span className="post-name">{p.author.name}</span> <span className="muted">@{p.author.username}</span>
        </a>
        <a href={permalink} {...ext} className="post-x" title="X で投稿を見る">
          <XLogo />
        </a>
      </div>
      <PostText text={p.text} />
      <a href={permalink} {...ext} className="post-time muted small">
        {p.createdAt ? <time dateTime={p.createdAt}>{formatJst(p.createdAt)}</time> : "X で投稿を見る"}
      </a>
    </li>
  );
}

function formatCount(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, "")}万`;
  return n.toLocaleString("ja-JP");
}

function Actions({ t, date, marks, act }: { t: Trend; date: string; marks: Marks; act: Act }) {
  const hidden = !!marks.hidden[t.id];
  const saved = !!marks.saved[t.id];
  return (
    <div className="actions">
      <button
        type="button"
        onClick={() =>
          act(
            saved
              ? { type: "unsave", id: t.id }
              : { type: "save", id: t.id, item: { title: t.name, url: xUrls.search(t.name), sourceName: t.source === "keyword" ? "X のキーワード検索" : "X のトレンド", date } },
          )
        }
        aria-pressed={saved}
      >
        {saved ? "保存を解除" : "保存"}
      </button>
      <button type="button" onClick={() => act({ type: hidden ? "unhide" : "hide", id: t.id })} aria-pressed={hidden}>
        {hidden ? "再表示" : "非表示"}
      </button>
    </div>
  );
}

function HistoryLabel({ t, report }: { t: Trend; report: DailyReport }) {
  const label = historyLabel(report.date, t.history, report.historyDays);
  if (!label) return null;
  const title =
    label === "初登場"
      ? `過去 ${report.historyDays} 日分のデータ（最大 30 日）の上位には入っていません`
      : "過去のトレンド上位との比較（トレンド名で照合。データのない日があると連続は途切れます）";
  return (
    <span className={label === "初登場" ? "history-label history-new" : "history-label"} title={title}>
      {label}
    </span>
  );
}

/** これまでの経緯（過去の日の順位と AI によるまとめ） */
function HistoryTimeline({ t }: { t: Trend }) {
  const h = t.history;
  if (!h || h.timeline.length === 0) return null;
  return (
    <details className="history">
      <summary>
        これまでの経緯（過去 30 日で {h.appearances - 1}日）
      </summary>
      <ol className="history-list">
        {h.timeline.map((e) => (
          <li key={e.date}>
            <span className="history-date">
              <Link href={pageHref({ date: e.date })}>{e.date}</Link> <span className="muted">{e.rank}位</span>
              {e.name !== t.name && <span className="muted">（{e.name}）</span>}
            </span>
            <span className="history-summary">{e.summary ? <><span className="reason-label">AI によるまとめ:</span> {e.summary}</> : <span className="muted">まとめなし</span>}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}

function TrendName({ t }: { t: Trend }) {
  const search = safeHref(xUrls.search(t.name));
  return search ? (
    <a href={search} {...ext}>
      {t.name}
    </a>
  ) : (
    <>{t.name}</>
  );
}

function Posts({ t }: { t: Trend }) {
  return (
    <>
      {t.posts.length > 0 && (
        <details className="posts">
          <summary>代表投稿（{t.posts.length}件）</summary>
          <ul className="post-list">
            {t.posts.map((p) => (
              <PostItem key={p.id} p={p} />
            ))}
          </ul>
        </details>
      )}
      {t.postsError && <p className="muted small">{t.postsError}</p>}
    </>
  );
}

/** 同じ話題と AI が判断したトレンド（代表のカードの中に並べる） */
function RelatedTrends({ members, report, marks, act }: { members: Trend[]; report: DailyReport; marks: Marks; act: Act }) {
  if (members.length === 0) return null;
  return (
    <section className="related" aria-label="同じ話題のトレンド">
      <p className="related-title small muted">同じ話題のトレンド（AI の判断）</p>
      <ul className="related-list">
        {members.map((m) => (
          <li key={m.id} className="related-item">
            <div className="card-meta">
              <HistoryLabel t={m} report={report} />
              {m.tweetCount !== null && <span>{formatCount(m.tweetCount)}件の投稿（24 時間）</span>}
            </div>
            <h4 className="related-name" id={`t-${m.id}`}>
              <span className="rank">{m.rank}.</span> <TrendName t={m} />
            </h4>
            {m.assessment?.summary && (
              <p className="card-summary small">
                <span className="reason-label">AI によるまとめ:</span> {m.assessment.summary}
              </p>
            )}
            <Posts t={m} />
            <HistoryTimeline t={m} />
            <Actions t={m} date={report.date} marks={marks} act={act} />
          </li>
        ))}
      </ul>
    </section>
  );
}

export function TrendCard({ t, report, marks, act, members = [] }: { t: Trend; report: DailyReport; marks: Marks; act: Act; members?: Trend[] }) {
  const a = t.assessment;
  const interest = isInterest(t, report.minRelevanceScore) || members.some((m) => isInterest(m, report.minRelevanceScore));
  return (
    <article className="card" aria-labelledby={`t-${t.id}`}>
      <div className="card-meta">
        <span className={`badge badge-${t.category}`}>{CATEGORY_LABELS[t.category]}</span>
        <HistoryLabel t={t} report={report} />
        {t.source === "keyword" && <span title="X のトレンドではなく、設定したキーワードで検索した最近の投稿です">キーワード検索</span>}
        {t.tweetCount !== null && <span>{formatCount(t.tweetCount)}件の投稿（24 時間）</span>}
        {interest && (
          <span className="interest" title="関心テーマとの関連（キーワード一致、または AI の関連度）。重要度ではありません。">
            関心に合いそう{t.interestMatches?.length ? `（${t.interestMatches.map((m) => m.keyword).join("・")}）` : ""}
          </span>
        )}
      </div>
      <h3 className="card-title" id={`t-${t.id}`}>
        {t.source !== "keyword" && (
          <>
            <span className="rank">{t.rank}.</span>{" "}
          </>
        )}
        <TrendName t={t} />
        {members.length > 0 && <span className="related-count muted small"> ほか {members.length}件</span>}
      </h3>
      {a?.summary && (
        <p className="card-summary">
          <span className="reason-label">AI によるまとめ:</span> {a.summary}
        </p>
      )}
      {a && a.assessor.provider === "bedrock" && (
        <p className="reason small muted">
          関心との関連: {a.reason}
          <span className="score" title="関心テーマとの関連度です。話題の重要性・正確性ではありません。">
            関連度 {a.relevanceScore}
          </span>
        </p>
      )}
      <Posts t={t} />
      <HistoryTimeline t={t} />
      <Actions t={t} date={report.date} marks={marks} act={act} />
      <RelatedTrends members={members} report={report} marks={marks} act={act} />
    </article>
  );
}

function Chip({ active, onClick, title, children }: { active: boolean; onClick: () => void; title?: string; children: ReactNode }) {
  return (
    <button type="button" className={active ? "chip chip-active" : "chip"} aria-pressed={active} onClick={onClick} title={title}>
      {children}
    </button>
  );
}

function Filters({ filter, onChange, count, interestCount }: { filter: ReaderFilter; onChange: (f: ReaderFilter) => void; count: number; interestCount: number }) {
  return (
    <div className="filters">
      <div className="filter" role="group" aria-label="カテゴリで絞り込み">
        <Chip active={filter.category === null} onClick={() => onChange({ ...filter, category: null })}>
          すべて
        </Chip>
        {CATEGORY_IDS.map((c) => (
          <Chip key={c} active={filter.category === c} onClick={() => onChange({ ...filter, category: c })} title={CATEGORY_DESCRIPTIONS[c]}>
            {CATEGORY_LABELS[c]}
          </Chip>
        ))}
      </div>
      <div className="filter" role="group" aria-label="表示の切り替え">
        <Chip active={filter.interestOnly} onClick={() => onChange({ ...filter, interestOnly: !filter.interestOnly })} title="関心テーマのキーワード一致、または AI の関連度が高いトレンド">
          関心に合いそう（{interestCount}）
        </Chip>
        <Chip active={filter.showHidden} onClick={() => onChange({ ...filter, showHidden: !filter.showHidden })}>
          非表示も表示
        </Chip>
        <span className="muted small filter-count" aria-live="polite">
          {count}件
        </span>
      </div>
    </div>
  );
}

/** トレンド一覧（最新の日・日付別の両方） */
export function TrendsPage({
  view,
  marks,
  act = noop,
  filter,
  onFilter,
  isLatest,
}: {
  view: ReportView;
  marks: Marks;
  act?: Act;
  filter: ReaderFilter;
  onFilter: (f: ReaderFilter) => void;
  isLatest: boolean;
}) {
  const list = useMemo(() => (view.kind === "ok" ? filterTrends(view.report.trends, filter, marks, view.report.minRelevanceScore) : []), [view, filter, marks]);
  if (view.kind === "error") return <ErrorNotice message={view.message} />;
  if (view.kind === "no-data")
    return (
      <>
        <StatusBar status={view.status} />
        <p className="empty">まだデータがありません。最初の更新後に表示されます。</p>
      </>
    );
  if (view.kind === "not-found")
    return (
      <>
        <StatusBar status={view.status} />
        <p className="empty">{view.date} のデータはありません。</p>
        <p>
          <Link href={pageHref({ view: "archive" })}>日別の一覧へ</Link>
        </p>
      </>
    );
  const { report } = view;
  const visible = report.trends.filter((t) => !marks.hidden[t.id]);
  const interestCount = visible.filter((t) => isInterest(t, report.minRelevanceScore)).length;
  const hasAi = report.trends.some((t) => t.assessment?.assessor.provider === "bedrock");
  const fromTrends = list.filter((t) => t.source !== "keyword");
  const fromKeywords = list.filter((t) => t.source === "keyword");
  const keywordNames = report.trends.filter((t) => t.source === "keyword").map((t) => t.name);
  const cards = (ts: Trend[]) => (
    <div className="cards">
      {groupTrends(ts).map(({ head, members }) => (
        <TrendCard key={head.id} t={head} report={report} marks={marks} act={act} members={members} />
      ))}
    </div>
  );
  return (
    <>
      <StatusBar status={view.status} />
      <h2 className="report-date">
        <XLogo size={18} /> {isLatest ? "今日の" : `${report.date} の`}トレンド <span className="muted small">（{report.location.name}・{report.date}）</span>
      </h2>
      <p className="note">
        X のトレンド上位と、それぞれの代表的な公開投稿です。
        {keywordNames.length > 0 ? `あわせて、キーワード（${keywordNames.map((k) => `「${k}」`).join("")}）で検索した最近の投稿も載せています。` : ""}
        {hasAi ? "まとめと「同じ話題」のまとまりは AI（Amazon Bedrock）が代表投稿から作ったものです。" : ""}
        「N日連続」「N日ぶり」「初登場」は過去 30 日のトレンド上位との比較です。
        関連度は関心テーマ（{report.interests.map((l) => `「${l}」`).join("")}）との近さで、話題の重要性・正確性ではありません。
      </p>
      {report.status === "partial" && <p className="notice notice-info">一部のトレンドで代表投稿を取得できませんでした。</p>}
      {report.postsRemoved && <p className="notice notice-info">投稿の本文は、X 上での削除・変更に合わせるため最新の日だけ表示しています（この日はトレンド名とまとめのみ）。</p>}
      <Filters filter={filter} onChange={onFilter} count={list.length} interestCount={interestCount} />
      {list.length === 0 ? (
        <p className="empty">{report.trends.length === 0 ? "トレンドはありませんでした。" : "条件に合うトレンドはありません。"}</p>
      ) : (
        <>
          {fromTrends.length > 0 && cards(fromTrends)}
          {fromKeywords.length > 0 && (
            <>
              <h3 className="section-title">キーワード検索</h3>
              {cards(fromKeywords)}
            </>
          )}
        </>
      )}
    </>
  );
}

export function ArchivePage({ view }: { view: ArchiveView }) {
  switch (view.kind) {
    case "error":
      return <ErrorNotice message={view.message} />;
    case "no-data":
      return (
        <>
          <StatusBar status={view.status} />
          <p className="empty">まだデータがありません。</p>
        </>
      );
    case "ok": {
      const dates = [...view.index.dates].sort((a, b) => b.date.localeCompare(a.date));
      return (
        <>
          <StatusBar status={view.status} />
          <h2 className="report-date">日別のトレンド</h2>
          <ul className="archive">
            {dates.map((d) => (
              <li key={d.date}>
                <Link href={pageHref({ date: d.date })}>{d.date}</Link>
                <span className="archive-count">トレンド {d.trendCount}件</span>
                {d.status === "partial" && <span className="archive-note">一部の代表投稿を取得できず</span>}
              </li>
            ))}
          </ul>
        </>
      );
    }
  }
}

export function SavedPage({ marks, act = noop }: { marks: Marks; act?: Act }) {
  const items = Object.entries(marks.saved).sort(([, a], [, b]) => b.savedAt.localeCompare(a.savedAt));
  return (
    <section>
      <h2 className="report-date">保存したトレンド</h2>
      <p className="note">保存・非表示はこのブラウザーの中だけに記録されます（他の端末とは同期しません）。</p>
      {items.length === 0 ? (
        <p className="empty">保存したトレンドはありません。</p>
      ) : (
        <ul className="rows">
          {items.map(([id, s]) => {
            const href = safeHref(s.url);
            return (
              <li key={id} className="row">
                <div className="card-meta">
                  <span>{s.sourceName}</span>
                  <Link href={pageHref({ date: s.date })}>{s.date}</Link>
                </div>
                <div className="row-title">{href ? <a href={href} {...ext}>{s.title}</a> : s.title}</div>
                <div className="actions">
                  <button type="button" onClick={() => act({ type: "unsave", id })}>
                    保存を解除
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function UsageTable({ usage }: { usage: Usage }) {
  const rows: Array<[string, string]> = [
    ["X API のリクエスト", `${usage.xRequests}回（うちトレンド ${usage.xTrendRequests}回）`],
    ["X API で読んだ投稿", `${usage.xPostReads}件`],
    ["X API で読んだユーザー", `${usage.xUserReads}件`],
    ["X API の推定費用（上限値）", `$${usage.xEstimatedUsd.toFixed(3)}`],
    ["AI（Bedrock）の呼び出し", `${usage.aiCalls}回（トレンド ${usage.aiTrends}件）`],
    ["AI のトークン", `入力 ${usage.inputTokens.toLocaleString("ja-JP")}・出力 ${usage.outputTokens.toLocaleString("ja-JP")}`],
  ];
  return (
    <div className="table-wrap">
      <table className="sources">
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k}>
              <th scope="row">{k}</th>
              <td>{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const RUN_LABELS = { ok: "成功", partial: "一部失敗", failed: "失敗", skipped: "省略（別の実行中）" } as const;

/** 取得状態（直近の実行・使用量・推定費用） */
export function StatusPage({ view }: { view: ReportView }) {
  if (view.kind === "error") return <ErrorNotice message={view.message} />;
  const lr = view.status.lastRun;
  return (
    <section>
      <StatusBar status={view.status} />
      <h2 className="report-date">取得状態</h2>
      <p className="note">
        X API（従量課金）の推定費用は公式の単価から計算した上限値です。同じ日に同じ投稿・ユーザーを読んだ分は X 側で重複除外されるため、実際の請求はこれ以下になる見込みです。実際の請求額は X の Developer Console で確認してください。
      </p>
      <h3 className="section-title">直近の実行</h3>
      {lr ? (
        <>
          <p>
            <time dateTime={lr.at}>{formatJst(lr.at)}</time>（JST）: {RUN_LABELS[lr.status]}
            {lr.message && <span className="error-text">（{lr.message}）</span>}
          </p>
          {lr.usage && <UsageTable usage={lr.usage} />}
        </>
      ) : (
        <p className="empty">まだ実行されていません。</p>
      )}
      {view.kind === "ok" && (
        <>
          <h3 className="section-title">最新のデータ（{view.report.date}）</h3>
          <p className="small muted">
            地域: {view.report.location.name}（WOEID {view.report.location.woeid}）・トレンド {view.report.trends.length}件・代表投稿{" "}
            {view.report.trends.reduce((n, t) => n + t.posts.length, 0)}件
          </p>
        </>
      )}
    </section>
  );
}
