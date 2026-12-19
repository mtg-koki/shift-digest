# AGENTS.md

Claude、Codex、Gemini で共用する指示。`CLAUDE.md` はこのファイルを読み込むだけ。

Shift Digest: X の日本のトレンド上位と代表的な公開投稿を X API で 1 日 1 回取得し、AI（Bedrock）で「何が話題か」をまとめて表示する**自分専用の X トレンドまとめ**。詳細は README.md、設計は docs/x-trends-design.md。

## 構成（AWS）

- Web: Next.js App Router を静的エクスポート（`out/`）→ S3（非公開）+ CloudFront（OAC）。画面は `index.html` 1 枚で、クエリで切り替え（`/` 今日のトレンド、`&category= &interest=1 &hidden=1` 絞り込み、`/?view=archive|saved|status`、`/?date=`）
- アクセス制御: CloudFront Functions（viewer-request、全ビヘイビア）の Basic 認証 `infra/app/functions/basic-auth.js`。期待値は KeyValueStore の `basic-auth-sha256`（CLI で投入、Terraform・Git に入れない。未設定なら全員 401）
- データ: ブラウザーが同一オリジンの `/data/*.json` を fetch。`index.json`（latest・日付一覧）、`reports/YYYY-MM-DD.json`（トレンド・まとめ・代表投稿）、`status/last-run.json`（使用量・推定費用）。非表示・保存は localStorage のみ（同期なし。既読の機能は持たない）
- バッチ: EventBridge Scheduler（毎日 7:00 Asia/Tokyo）→ Lambda コンテナー（`Dockerfile.lambda`、x86_64、VPC なし）。X API v2（`src/batch/x/`、app-only Bearer Token）でトレンド（WOEID）→ トレンドごとに recent search。同じ日に再実行すると当日分を作り直す（X API の課金が再度発生）
- X API の Bearer Token: SSM Parameter Store の SecureString（`/<prefix>/x-bearer-token`、ユーザーが CLI で投入）。Lambda には名前だけを渡す。ローカルは `.env` の `X_BEARER_TOKEN`
- AI（任意）: Amazon Bedrock Converse のみ（`src/batch/assess/bedrock.ts`）。トレンド名・投稿本文からまとめ・分類・関連度、その後に 1 日 1 回、同じ話題のトレンドのグループ分け（`parseGroups` で検証）。モデル ID 未設定ならキーワード一致のみ（まとめ・まとまりなし）
- 経緯（`src/shared/history.ts`）: バッチが過去 30 日の日次データのトレンド名・順位・AI のまとめから「N日連続」等と過去のまとめを計算して日次データに書く。投稿本文・投稿者は使わない・書かない
- S3 は 2 バケット: site（Web ＋ `data/`）と internal（`state/` `locks/`。配信しない）
- IaC: `infra/bootstrap` → `infra/app`。CI/CD は GitHub Actions + OIDC、apply 等は手動かつ `production` の承認付き。リソース名は `shift-digest-<略称>[-<用途>]-01`

## コマンド

```bash
npm run check            # lint + typecheck + test（変更後は必ず通す）
npm run batch:offline    # 架空の X でバッチ（ネットワーク・トークン不要）
npm run batch            # 実際の X API（.env の X_BEARER_TOKEN）。課金が発生するので確認してから
npm run dev              # 表示確認
npm run build && npm run preview   # 静的配信の確認（PREVIEW_AUTH_HASH で認証も再現）
terraform fmt -recursive infra && terraform -chdir=infra/app validate   # init -backend=false 後
```

## 守ること

- 情報源は X API だけ。スクレイピングしない。X の規約（Developer Policy・Display requirements）に従い、確認していない規約の内容・エンドポイント・単価を推測で書かない（公式 docs.x.com で確認）
- 代表投稿の表示は X の表示要件を守る: アイコン・表示名・@ユーザー名（プロフィールへのリンク）、改変しない本文（ハッシュタグは X 検索へのリンク）、投稿日時（投稿へのリンク）、X のロゴ
- 投稿本文・投稿者を持つのは最新の日のデータだけ。バッチは過去の日のデータから消す（削除・変更への追随）。この処理を壊さない
- 画像（メディア）を取得・保存しない（アイコンは X の画像配信をブラウザーが直接表示）。本文・トークンをログ出力しない。トレンド名・投稿本文は原文のまま。翻訳しない
- AI に渡すのはトレンド ID・トレンド名・投稿数・投稿本文（1 件 280 字まで）・関心テーマだけ。投稿 ID・投稿者・URL は渡さず、AI 出力の URL は採用しない。出力は `parseAssessments` で検証（未知/重複 ID・不正スコア・URL・@ユーザー名を拒否）。toolConfig を渡さない。AI のまとめは AI 作成と明示する
- X API の費用を守る: 1 日の投稿読み取り上限（`X_MAX_POST_READS_PER_DAY`）、トレンド数（既定 10）・検索キーワード数（`searchKeywords`、最大 10）、実行回数（1 日 1 回）。単価は `X_PRICES`（公式で確認した値）
- 外部への接続は `src/batch/net.ts` の検査（https のみ・内部アドレス拒否・リダイレクト先検査・サイズ/時間制限）を通す。X API はリダイレクトを追わない（認証ヘッダーを他のホストに送らない）
- 画面に HTML を埋め込まない（`dangerouslySetInnerHTML` 禁止）。リンクは `safeHref` で http(s) のみ。画面・データに内部のパスや接続先を出さない
- 文言は「今日のトレンド」「関心に合いそう」「AI によるまとめ」（各まとめに「不正確な場合があります」は付けない。2026-12-12 ユーザー判断）。「必読」等を使わない。スコアは関心との関連度であり重要度ではない
- 同じ名前のトレンドを重複登録しない。トレンド ID は日付＋トレンド名
- 認証を外した状態・認証関数を関連付けない状態で CloudFront に配信しない。パスワード・ハッシュをコード・Git・state・ログ・フロントエンドに置かない
- SSR・Server Actions・API Routes 等の実行時サーバー機能を使わない。サブパスのページを増やさない。DB・常時稼働サーバーを追加しない
- 1 日の AI 送信上限（既定 30 トレンド）・評価キャッシュ（前提が同じなら再評価しない）を壊さない
- Lambda のイメージ参照は Terraform（`release.auto.tfvars` の SHA → digest）だけが管理する。Web 配置で `data/` を消さない。関心テーマの変更はイメージの再発行→apply、件数等の設定は `batch_settings`→apply で反映
- 承認の範囲（2026-11-23 ユーザー判断）: Web 配置・イメージ発行・バッチの手動実行・PR のマージは確認なしで進めてよい（GitHub の承認も不要）。terraform apply は plan を見せて確認し、GitHub の `apply-approval` 承認を経る。destroy・state 操作・新しい外部公開・認証の変更・Bedrock の利用手続き（同意・課金）・新しい課金の発生は確認なしに行わない
- モデル ID・料金・提供状況は推測で書かない（公式ドキュメント・AWS Price List で確認）

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
