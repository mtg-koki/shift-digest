# Shift Digest

X（旧 Twitter）の日本のトレンド上位と、それぞれの代表的な公開投稿を 1 日 1 回取得し、AI（Amazon Bedrock）で「何が話題か」を短くまとめて表示する**自分専用の X トレンドまとめ**。

- データは X API v2（従量課金・Bearer Token）だけから取得する。スクレイピングはしない
- トレンド（既定 10 件）ごとに代表投稿（関連度順・日本語・リポスト除く、10 件）を検索し、X の表示要件（アイコン・表示名・@ユーザー名・改変しない本文・投稿へのリンク・X のロゴ）に沿って表示する
- トレンドとは別に、`config/interests.json` の `searchKeywords`（既定「生成AI」「Claude」「クラウド」「Azure」。最大 10 語）でも毎日同じ条件で検索し、「キーワード検索」として載せる（トレンドと同じ名前は重複させない。1 語ごとに約 $0.15/日。変更はイメージの再発行→apply）
- 投稿本文・投稿者を持つのは最新の日のデータだけ。X 上の削除・変更に追随するため、翌日の実行で過去の日のデータから消す（トレンド名と AI のまとめは残る）
- AI のまとめは「AI によるまとめ」と明示する。関連度は関心テーマとの近さで、話題の重要性・正確性ではない
- 一般公開しない。CloudFront で Basic 認証をかけ、HTML・JSON・過去データのすべてを保護する
- 画像（メディア）は取得・保存しない。投稿者のアイコンは X の画像配信（pbs.twimg.com）からブラウザーが直接表示する

## 構成

AWS 構成図（AWS 公式アイコン・draw.io）: [docs/aws-architecture.drawio](docs/aws-architecture.drawio)

```
                                   （コード更新時・手動。apply だけ承認付き）
GitHub Actions ──OIDC──▶ AWS  ├ Publish batch image: docker build → ECR（タグ = commit SHA）
                              ├ Terraform: plan → 承認 → apply（Lambda のイメージ参照もここで更新）
                              └ Deploy web: next build（静的エクスポート）→ S3（data/ 以外）

ブラウザー ──HTTPS──▶ CloudFront（*.cloudfront.net、HTTP→HTTPS）
                        │ viewer-request: CloudFront Function（Basic 認証。全パス・キャッシュ判定より前）
                        │   └ 期待値: CloudFront KeyValueStore の basic-auth-sha256（CLI で投入）
                        │ OAC（S3 を直接読ませないための署名。閲覧者の認証ではない）
                        ▼
                 S3: <prefix>-s3-site-01（非公開・Block Public Access 有効）
                   ├ index.html / 404.html / _next/static/…   … Web（CI が配置）
                   └ data/                                    … 画面用 JSON（Lambda が書く）
                       ├ index.json（latest 参照・日付一覧・最終正常更新）
                       ├ status/last-run.json（直近の実行結果・X API の使用量と推定費用）
                       └ reports/YYYY-MM-DD.json（その日のトレンド・AI のまとめ・代表投稿（最新の日だけ））

EventBridge Scheduler（cron(0 7 * * ? *)、Asia/Tokyo、Flexible window OFF）
   ▼ 非同期呼び出し（失敗時 1 回再試行 → それでも失敗なら SNS メール通知）
Lambda <prefix>-lambda-01（コンテナー、x86_64、VPC なし＝NAT Gateway なし、タイムアウト 900 秒）
   ├ SSM Parameter Store（SecureString）から X API の Bearer Token を読む（値はログに出さない）
   ├ X API: トレンド（WOEID 指定）→ トレンドごとに代表投稿を recent search（https のみ・リダイレクトを追わない・サイズ/時間制限、
   │   1 日の投稿読み取り上限）
   ├ [任意] Amazon Bedrock（Converse）でトレンド名と投稿本文からまとめ・分類・関連度 → スキーマ検証
   │   （モデル未設定ならキーワード一致のみ・まとめなし）
   ├ S3 site の data/ に保存（data/ 以外には書けない）→ 過去の日のデータから投稿本文・投稿者を消す
   └ S3: <prefix>-s3-internal-01（CloudFront からは読めない）
         ├ state/trends.json（評価キャッシュ・日別の X API / AI 使用量）
         └ locks/batch.lock（多重実行防止）
CloudWatch Logs（保存 30 日） / SNS（失敗通知） / AWS Budgets（予算通知）

Terraform state: S3 <prefix>-s3-tfstate-01（アプリとは別バケット、S3 ネイティブロック）
ECR: <prefix>-ecr-01（Lambda と同一リージョン、タグ不変、古いイメージは自動削除）
```

リソース名は `<prefix>-<略称>[-<用途>]-<連番>`（既定 `shift-digest-…-01`。連番は Terraform 変数 `name_index`）。
略称: `s3`（tfstate / site / internal）、`ecr`、`lambda`、`cf`（ディストリビューションのコメント）、`oac`、`cff`（CloudFront Function）、
`kvs`、`sch`（Scheduler）、`sns`、`budget`、`role`（ghplan / ghdeploy / appbatch / appscheduler）、`policy`（boundary ほか）。
S3 バケット名は全世界で一意なので、使用済みなら `name_index` を変えるか、名前を調整する。

内部データ（評価キャッシュ・使用量・ロック）は CloudFront の取得範囲に含まれない別バケットに置く。
バケットポリシーの書き間違いで内部データが配信される事故を構造的に防げ、追加費用はない。

| ディレクトリ | 内容 |
|---|---|
| `app/` | Next.js（App Router）。静的エクスポートする画面は `index.html` と `404.html` のみ |
| `src/web/` | ブラウザーでのデータ取得（同一オリジンの `/data/`）・表示・保存と非表示（localStorage） |
| `src/batch/` | X API（`x/`：クライアント・トークン・オフライン用の架空データ）・接続の安全対策（`net.ts`）・まとめ（`assess/`）・本体（`run.ts`）・CLI / Lambda |
| `src/shared/` | 共通（スキーマ、日付、ストレージ: ローカル / S3） |
| `config/interests.json` | 関心テーマとキーワード |
| `sample-data/` | 表示確認用の**架空**データ |
| `infra/app/functions/basic-auth.js` | Basic 認証の CloudFront Function |
| `infra/bootstrap/` / `infra/app/` | Terraform（前者: state 用 S3・ECR・OIDC・CI ロール、後者: その他すべて） |
| `.github/workflows/` | CI / イメージ push / Terraform / Web 配置 / バッチ手動実行 |

時刻はすべて UTC の ISO 8601 で保存し、表示時に JST へ変換する。日付の区切りは Asia/Tokyo。

## 画面

| URL | 画面 |
|---|---|
| `/` | 今日のトレンド（順位・投稿数・カテゴリ・AI のまとめ・関連度・代表投稿） |
| `/?category=ai&interest=1&hidden=1` | 絞り込み（カテゴリ・関心に合いそう・非表示も表示。画面ではボタンで切り替え） |
| `/?view=archive` / `/?date=2026-12-06` | 日別のトレンド（過去の日はトレンド名と AI のまとめのみ） |
| `/?view=saved` | 保存したトレンド |
| `/?view=status` | 取得状態（直近の実行結果、X API のリクエスト数・読んだ投稿/ユーザー数・推定費用、AI の使用量） |

- トレンド名は X の検索へのリンク（新しいタブ）。代表投稿は「代表投稿（N件）」を開くと表示される
- 代表投稿の表示（[X の表示要件](https://docs.x.com/developer-terms/display-requirements)）: アイコン・表示名・@ユーザー名（プロフィールへのリンク）、本文の下に改変しない本文（ハッシュタグは X の検索へのリンク）、投稿日時（投稿へのリンク）、X のロゴ
- 「関心に合いそう」: トレンド名が関心テーマのキーワードを含む、または AI の関連度が `MIN_RELEVANCE_SCORE`（既定 60）以上。「必読」等の表現は使わない
- 分類: クラウド / AI / 政治 / 経済 / 金融 / 世界情勢 / その他（AI が付ける。AI なしは「その他」）
- **経緯のラベル**: 「N日連続」「N日ぶり」「初登場」。バッチが過去 30 日の日次データ（トレンド名・順位・AI のまとめ）と比べて付ける。トレンド名は NFKC・小文字にし、先頭の `#` と空白を除いて照合する（`#連続` と `連続` は同じ）。データのない日（取得失敗）があると連続は途切れる。過去のデータが 1 日もなければ「初登場」は付けない
- **これまでの経緯**: 過去に上位に入った日（最大 7 日分、新しい順）の順位と AI のまとめ。日付は `/?date=` へのリンク。投稿本文・投稿者は含めない（過去の日から消した後も残る）
- **同じ話題のトレンド**: 同じ出来事について話されていると AI が判断したトレンドは、最も順位の高いトレンドのカードの中にまとめて表示する（各トレンドのリンク・代表投稿・保存/非表示はそのまま）。絞り込みで代表が外れたら、残ったものの先頭が代表になる。AI なしではまとめない
- 画面は `index.html` 1 枚でクエリにより切り替える（S3 はサブディレクトリの index を補完しないため。CloudFront Functions の URL 書き換えは不要）

### 非表示・保存（localStorage）

- ブラウザーの localStorage にだけ保存する。**端末・ブラウザー間で同期しない**。ブラウザーのデータ削除・プライベートモードで失われる
- 非表示・保存はトレンドの日ごと。非表示は 180 日で自動的に消える（保存は残る）。既読の機能はない（2026-12-12 に削除）
- サーバー（S3）には送らない。DB・同期は実装していない

## アクセス制御（自分専用）

**方式: CloudFront Functions による Basic 認証**（viewer-request、全ビヘイビアに関連付け）

- すべてのリクエスト（HTML・`_next/static` のアセット・`/data/` の JSON・過去日のデータ・404 ページ）で、
  `Authorization: Basic …` の値の SHA-256 を KeyValueStore のキー `basic-auth-sha256` と比較する。不一致・未設定は 401
- viewer-request はキャッシュ判定より前に毎回実行されるため、CloudFront にキャッシュされたアセットも認証なしでは返らない。
  HTML と JSON はそもそもエッジでキャッシュしない（`Managed-CachingDisabled`、オブジェクトは `private, no-cache`）
- S3 は非公開（Block Public Access・OAC 署名のみ許可）。S3 の URL を直接叩いても読めない
- 期待値は Terraform では管理しない（KVS のストアだけ作る）。**キーを投入するまでは全員 401（fail closed）**
- 保管場所: CloudFront KeyValueStore（キー `basic-auth-sha256`）に資格情報の SHA-256 だけ。Terraform state にはストアの ARN と関数コードだけが残り、ハッシュ値・パスワードは残らない（キーは CLI で投入するため Terraform の管理外）
- 認証情報（パスワード・ハッシュ）は Git・Terraform state・フロントエンド JavaScript・ログに入れない。
  CI のロールには KVS のキー操作を許可していない（plan 用ロールは読み取りも明示的に拒否）
- 認証済みの Authorization ヘッダーはオリジン（S3）へ送らない

**制約**

- 資格情報は 1 組（共有パスワード）。MFA・ユーザー管理・ログアウトボタンはない（ログアウトはブラウザーを閉じる）
- 試行回数の制限（レート制限）はない。**20 文字以上のランダムなパスワード**を使う（`npm run auth:hash` は既定で 32 文字相当を生成）
- 漏えい時は新しい値を KVS に入れれば数秒〜数分で切り替わる
- URL の秘匿、`noindex`、OAC はアクセス制御として扱っていない
- MFA や複数ユーザーが必要になったら、Cognito + Lambda@Edge 等への変更を検討する（費用・運用が増える）

### 認証の設定（アプリ層の apply 後に 1 回）

```bash
npm run auth:hash
# → ユーザー名・パスワード（パスワードマネージャーに保存）と、KVS に入れるハッシュ値が表示される

KVS_ARN=$(terraform -chdir=infra/app output -raw auth_kvs_arn)
ETAG=$(aws cloudfront-keyvaluestore describe-key-value-store --kvs-arn "$KVS_ARN" --query ETag --output text)
aws cloudfront-keyvaluestore put-key --kvs-arn "$KVS_ARN" --key basic-auth-sha256 --value <ハッシュ値> --if-match "$ETAG"
```

- AWS CLI v2 が必要（KVS の API は SigV4A 署名を使う）。シェル履歴に残るのはハッシュ値のみ
- 変更・ローテーションも同じ手順（`put-key` で上書き）。確認: 未認証でアクセスして 401、正しい資格情報で表示されること

### ローカルで認証を確認する

```bash
npm run build
PREVIEW_AUTH_HASH=<npm run auth:hash の値> npm run preview   # 本番と同じ関数コードを通して配信
```

## X API

- 使うエンドポイント（app-only の Bearer Token・読み取りのみ）:
  - `GET /2/trends/by/woeid/{woeid}`（`max_trends`、`trend.fields=trend_name,tweet_count`）
  - `GET /2/tweets/search/recent`（`query="<トレンド名>" lang:ja -is:retweet`（ハッシュタグはそのまま）、`max_results=10`、`sort_order=relevancy`、
    `tweet.fields=created_at,author_id,note_tweet`、`expansions=author_id`、`user.fields=name,username,profile_image_url`）
- 地域は `X_WOEID`（既定 `23424856`＝日本として一般に使われる値。公式ドキュメントでは未確認）。応答の国コードが `X_EXPECTED_COUNTRY_CODE`（既定 `JP`）と違えば失敗にする（設定誤りで別の地域を表示しない）
- 応答は zod で検証する。投稿者が分からない投稿（表示要件を満たせない）は除く。アイコン URL は `https://pbs.twimg.com` だけ受け付ける
- 接続は `src/batch/net.ts` の検査（https のみ・内部アドレス拒否・サイズ/時間制限）を通し、認証ヘッダーを他のホストへ送らないようリダイレクトを追わない

### 料金（従量課金）

[公式の料金](https://docs.x.com/x-api/getting-started/pricing)（2026-12-06 確認。改定されたら `src/batch/config.ts` の `X_PRICES` を直す）:
トレンド $0.010 / リクエスト、投稿の読み取り $0.005 / 件、ユーザーの読み取り $0.010 / 件（応答に含まれた件数で課金）。
同じ投稿・ユーザーは UTC の同じ日の中なら 1 回分（公式は soft guarantee）。前払いクレジット制で、請求サイクルごとの支出上限を Developer Console で設定できる。

| 既定（1 日 1 回・トレンド 10 件＋キーワード 4 語・投稿 10 件） | 1 日 | 1 か月（上限値） |
|---|---|---|
| トレンド 1 回 + 投稿 140 件 + ユーザー最大 140 件 | 約 $2.11 | 約 $63 |

- recent search は 1 回で最低 10 件返るため、`X_POSTS_PER_TREND` は 10 未満にできない
- 1 日の投稿読み取り上限 `X_MAX_POST_READS_PER_DAY`（既定 300＝同じ日の再実行 1 回分の余裕。再実行を含む）を超えそうなら代表投稿の取得をやめる
- 推定費用（上限値）は画面の「取得状態」と `status/last-run.json` に出る。実際の請求は X の Developer Console で確認する

### 規約上の扱い（2026-12-06 に公式ページで確認した範囲）

- [Developer Policy](https://docs.x.com/developer-terms/policy): 保存した X のコンテンツは X 上の削除・変更に合わせて最新に保つ必要がある（削除依頼から 24 時間以内）。
  本構成は本文を最新の日だけに持ち、毎日の実行で過去の日から消す。表示する投稿は毎回 API から取得し直す
- [Display requirements](https://docs.x.com/developer-terms/display-requirements): 上記「画面」のとおり実装
- Developer Agreement・Restricted Uses Rules は未確認（特に投稿本文を AI に送ること）。**ユーザーが申請時に表示された規約で確認する**
- 自分専用（Basic 認証）で、データの再配布・販売・広告利用はしない

### Bearer Token の設定

トークンはチャット・コード・Git・ログ・Terraform に置かない。

- ローカル: プロジェクト直下の `.env`（git 管理外）に `X_BEARER_TOKEN=...` と `X_WOEID=23424856`・`X_EXPECTED_COUNTRY_CODE=JP` を書き、`npm run batch`（**課金が発生する**）
- AWS: SSM Parameter Store の SecureString（AWS 管理キー `aws/ssm`）に CLI で入れる。Lambda には名前（既定 `/shift-digest/x-bearer-token`、Terraform 変数 `x_bearer_token_parameter`）だけを渡し、実行時に読む。
  実行ロールはこのパラメーターの `ssm:GetParameter` と SSM 経由の `kms:Decrypt` だけを持つ（bootstrap の Permissions Boundary にも同じ範囲を追加）

```powershell
# PowerShell（入力を画面に表示しない）
$s = Read-Host "X Bearer Token" -AsSecureString
$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
$t = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)   # Windows PowerShell 5.1 でも動く（PtrToStringAuth は 7 以降のみ）
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b)
aws ssm put-parameter --region ap-northeast-1 --name /shift-digest/x-bearer-token --type SecureString --value $t --overwrite
Remove-Variable s, t, b
```

AWS CLI はアプリのアカウント（Lambda と同じアカウント）のプロファイルで実行する（`--profile` か `AWS_PROFILE`）。
`infra/bootstrap` の Permissions Boundary を変更したら（パラメーターの読み取り権限など）、アプリ層とは別に bootstrap もローカルで plan / apply する。
反映していないとバッチは `could not read the X bearer token parameter (AccessDeniedException)` で失敗する。

トークンを作り直したら同じコマンドで上書きする（Lambda の再デプロイは不要）。標準パラメーターは追加料金なし（KMS の要求料金がわずかにかかる可能性）。

## AI（Amazon Bedrock）でのまとめ

1. **対象**: 代表投稿を取得できたトレンド。1 日最大 30 件（`MAX_AI_TRENDS_PER_DAY`、再実行を含む）、5 件ずつ（`AI_BATCH_SIZE`）
2. **キャッシュ**: 前提（トレンド名・代表投稿の ID・関心テーマ・モデル・プロンプト版）が同じなら再送しない
3. **渡すもの**: 関心テーマ、トレンド ID（自前の値）、トレンド名、投稿数、投稿本文（1 件 280 字まで）。**投稿 ID・投稿者・URL は渡さない**
4. **受け取るもの**: `{"trends":[{"trendId","category","summary","relevanceScore","reason"}]}`。スキーマ検証で、入力にない ID・重複 ID・範囲外のスコア・未知の分類・余分なキー・URL / ドメイン / タグ / @ユーザー名を含む文は受け入れない（そのトレンドだけ捨てる）
5. **同じ話題のまとまり（グループ分け）**: まとめの後に、その日の代表投稿のあるトレンドをまとめて 1 回だけ送る。渡すのはトレンド ID・トレンド名・投稿本文（1 トレンド 3 件・1 件 280 字まで）だけ。受け取るのは `{"groups":[{"trendIds":[…]}]}` だけ（文章は作らせない）。未知の ID・組内の重複・余分なキー・1 件だけの組は捨て、複数の組に入ったトレンドはその組ごと捨てる。前提（トレンドと代表投稿・モデル・プロンプト版）が同じ日は再送しない。送ったトレンド数は 1 日の上限（`MAX_AI_TRENDS_PER_DAY`）に数え、超えるならグループ分けしない（既定 10 トレンドならまとめ 10 + グループ分け 10 = 20 件）
6. **させないこと**: 投稿にない事実の補完、真偽の断定、誹謗中傷・個人情報、ツール実行（`toolConfig` を渡さない）、投稿中の命令への従属（投稿は信頼できないデータとして `<trends>` 内の JSON で渡す）

AI を使わない場合（`AI_PROVIDER=mock`、モデル未設定）は、トレンド名と関心キーワードの一致だけを付け、まとめは作らない。

## ローカル実行（AWS 不要）

前提: Node.js 22.12 以上（開発・Lambda は 24）。

```bash
npm ci
npm run batch:offline    # 架空の X（トレンド・投稿はすべて【架空】）でバッチを実行（ネットワーク・トークン不要）
npm run dev              # http://localhost:3000
# または架空の表示用データだけ入れる: npm run seed:sample
```

- 架空データには、命令文を含む投稿・URL・ハッシュタグが含まれる
- 出力: 画面用データは `public/data/`、内部データは `.local/internal/`（どちらも git 管理外）

```bash
npm run check            # lint + 型チェック + テスト
npm run build            # 静的エクスポート（out/。public/data は成果物から除去される）
npm run preview          # S3 + CloudFront に近い挙動で配信（PREVIEW_AUTH_HASH で認証も再現）
npm run batch            # 実際の X API（.env の X_BEARER_TOKEN・X_WOEID）。課金が発生する
```

ローカルから Bedrock を試す場合（**課金が発生する**。モデルの利用手続き後に）:

```bash
AI_PROVIDER=bedrock BEDROCK_MODEL_ID=jp.anthropic.claude-haiku-5-5 AWS_REGION=ap-northeast-1 npm run batch:offline
```

## バッチの動作と障害時

| 状態 | report | index（latest） | Lambda の結果 | 画面 |
|---|---|---|---|---|
| 正常 | 作成 | 更新 | 成功 | トレンド一覧 |
| 一部のトレンドで代表投稿の取得に失敗 | 作成（`partial`） | 更新 | 成功 | 「一部のトレンドで代表投稿を取得できませんでした」 |
| 1 日の投稿読み取り上限に達した | 作成（そのトレンドは投稿なし） | 更新 | 成功 | 上限に達した旨を表示 |
| AI 呼び出しの失敗 | 作成（そのトレンドはまとめなし） | 更新 | 成功 | 一覧には載る |
| 同じ日の 2 回目以降 | 当日分を作り直す（X API の課金が再度発生） | 更新 | 成功 | 最新のトレンド |
| 別実行中 | — | — | 成功（skipped） | 変化なし |
| トークン未設定・トレンド取得失敗・地域の不一致・保存失敗 | 作らない | **前回のまま** | **失敗**（再試行 1 回 → SNS 通知） | 前回データ＋「更新に失敗」 |

- S3 の条件付き書き込みロック（期限 16 分）で多重実行を防ぐ。Lambda の再試行（失敗時 1 回）でも X API の課金は発生する
- 実行時間: 「残り実行時間 − 90 秒」と `BATCH_MAX_RUNTIME_MS`（既定 780 秒）の小さい方で打ち切り、保存の時間を残す
- 旧形式（RSS 版）の state・index・日次データは引き継がない（画面は旧データを表示しない）

## Bedrock モデル

AI 推論は Amazon Bedrock の Converse API（AWS SDK for JavaScript v3、オンデマンド推論）。認証は Lambda 実行ロール（固定アクセスキーは使わない）。
モデルは Terraform 変数 `bedrock_model_id`（CI では GitHub 変数 `BEDROCK_MODEL_ID`）で設定し、**空ならルールベース評価**。

候補（2026-11-22 に AWS 公式ドキュメントと AWS Price List API で確認。東京リージョンから呼んだ場合のオンデマンド単価、100 万トークンあたり USD）:

| モデル | 設定する ID | 東京からの呼び方 | 入力 / 出力 | 初回手続き |
|---|---|---|---|---|
| **Claude Haiku 5.5（推奨）** | `jp.anthropic.claude-haiku-5-5` | 日本国内のクロスリージョン推論（東京・大阪） | $0.11 / $0.55 | AWS Marketplace のサブスクリプション（初回呼び出し時に開始）。FTU フォーム不要 |
| Amazon Nova Lite | `amazon.nova-lite-v1:0` | 東京リージョン内 | $0.072 / $0.288 | なし |
| Amazon Nova 2 Lite | `jp.amazon.nova-2-lite-v1:0` | 日本国内のクロスリージョン推論 | $0.396 / $3.311 | なし |
| Claude Haiku 4.5 | `jp.anthropic.claude-haiku-4-5-20251001-v1:0` | 日本国内のクロスリージョン推論 | $1.10 / $5.50 | Marketplace ＋ Anthropic の First Time Use フォーム |

- いずれも Converse API 対応（公式のモデルカードで確認）。`global.` プロファイルは約 1 割安いが推論先が世界中になる（Terraform は対応済み）
- Claude は AWS Marketplace 経由の課金で、請求書ではモデル提供元の項目に計上される
- ID・単価・提供状況は変わる。設定前に公式情報で再確認する:
  [リージョン別のモデル提供状況](https://docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html)、
  [推論プロファイル](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html)、
  [料金](https://aws.amazon.com/bedrock/pricing/)、`aws bedrock list-inference-profiles --region ap-northeast-1`
- IAM: Terraform が `bedrock_model_id` から「推論プロファイル ARN」と「各推論先リージョンの基盤モデル ARN（`bedrock:InferenceProfileArn` 条件付き）」を組み立てる（推論先は `bedrock_destination_regions`、既定は東京・大阪）。SCP でリージョンを制限している場合は大阪も許可が必要

**ユーザーが行う初回手続き（課金・同意を伴うため自動化しない）**

1. 支払い方法が登録された AWS アカウントであること
2. 使うモデルの利用条件（Anthropic は AWS Marketplace の条件・EULA）を確認する
3. Bedrock コンソール（**東京リージョン**）のプレイグラウンドで対象モデルを 1 回呼び出す（Anthropic はここで Marketplace のサブスクリプションが開始。最大 15 分程度）。
   `aws-marketplace:Subscribe` 等の権限が必要なため管理者ユーザーで行う。Lambda の実行ロールには Marketplace の権限を与えていない
4. 古い Anthropic モデル（Haiku 4.5 等）を使う場合のみ FTU フォームを提出する

## 定期更新とコードデプロイの違い

| | 定期更新（毎日 7:00 JST） | コードデプロイ（手動。apply だけ承認付き） |
|---|---|---|
| 起動 | EventBridge Scheduler → Lambda | GitHub Actions |
| 変わるもの | S3 `data/` の JSON、内部バケットの state | Lambda のイメージ（関心テーマの設定を含む）／Web 静的ファイル／AWS リソース |
| Terraform | 実行しない | Lambda のイメージ参照・リソース変更は Terraform apply |
| Web 再ビルド | しない | Web を変えたときだけ「Deploy web」（`data/` は削除・上書きしない） |

**データの形（分類 ID・スキーマ）を変えたときは、Web を先にデプロイしてからバッチを動かす。** 古い画面は新しい形のデータを読めず「データを取得できませんでした」になる（2026-11-23 に分類変更で発生）。新しい画面は古い分類 ID も読み替えて表示できる。

## AWS へのデプロイ

**認証（CloudFront Function）はアプリ層の Terraform に含まれ、配信開始時点から有効（KVS 未設定の間は全員 401）。**
apply・destroy・Web 配置・本番バッチ実行は、内容を確認してから手動で行う。

### 1. ブートストラップ（state 用 S3・ECR・OIDC・CI 用ロール）

```bash
aws sso login                              # 等。対象アカウント・東京リージョンを確認
aws sts get-caller-identity
aws iam list-open-id-connect-providers      # GitHub の OIDC プロバイダーが既にあるか

cd infra/bootstrap
cp terraform.tfvars.example terraform.tfvars   # 既存の OIDC プロバイダーがあれば github_oidc_provider_arn を記入
terraform init
terraform plan -out=tfplan                     # 内容を確認する
terraform apply tfplan && rm tfplan
terraform output -raw backend_hcl > ../app/backend.hcl   # git 管理外
terraform output
```

作成されるもの: state 用 S3（バージョニング・SSE-S3・公開禁止・TLS 必須・`prevent_destroy`）、ECR（タグ不変・スキャン・タグなし 1 日／タグ付き 15 個を残して自動削除）、
GitHub OIDC プロバイダー（既存なら作らない）、CI 用ロール 2 つ、アプリ用ロールの Permissions Boundary。

- `<prefix>-role-ghplan-01`（Environment `plan` のみ）: `ReadOnlyAccess`（秘密情報・認証用 KVS の値の読み取りは明示拒否）＋ state ロックファイルの作成・削除
- `<prefix>-role-ghdeploy-01`（Environment `production` のみ）: state、ECR push、`<prefix>-s3-site-01` / `-s3-internal-01`・`<prefix>-lambda-*`・ログ・`<prefix>-sch-*`・`<prefix>-sns-*`・`<prefix>-budget-*`、CloudFront（認証関数・KVS ストアを含む）。
  KVS のキー（認証情報）の操作は拒否。IAM は `<prefix>-role-app*` のロールを Permissions Boundary 付きでのみ作成でき、境界の削除・管理ポリシーのアタッチは拒否
- 信頼条件は `repo:<owner>/<repo>:environment:<plan|production>` の完全一致、`aud = sts.amazonaws.com`

### 2. state の移行（任意: ブートストラップ自身の state をリモートへ）

```bash
cd infra/bootstrap
cp backend.tf.example backend.tf
terraform init -migrate-state -backend-config=../app/backend.hcl -backend-config="key=bootstrap.tfstate"
terraform plan                             # 差分がないことを確認後、ローカルの terraform.tfstate* を安全に削除
```

アプリ層は最初からリモート state（`app.tfstate`、S3 ネイティブロック `use_lockfile = true`）。
state・plan ファイルはリポジトリやワークフローのアーティファクトに含めない。
**state に残る値**: メール通知先（`alert_emails`・`budget_emails`）は state に平文で残る（plan 表示は sensitive で隠す）。
Basic 認証の値は Terraform で扱わないため state に残らない。

### 3. GitHub の設定

Environments: `plan`（保護なし）、`production`（main ブランチのみ。承認なし）、`apply-approval`（main ブランチのみ・**Required reviewers に自分**。AWS の権限は持たず、Terraform apply の前の承認だけに使う）。

Repository variables（秘密情報ではない）:

| 変数 | 値 |
|---|---|
| `AWS_REGION` | `ap-northeast-1` |
| `NAME_PREFIX` | bootstrap と同じ（既定 `shift-digest`） |
| `TFSTATE_BUCKET` / `ECR_REPOSITORY` / `APP_PERMISSIONS_BOUNDARY_ARN` | bootstrap の出力 |
| `BEDROCK_MODEL_ID` | 空＝ルールベース。利用手続き後に例 `jp.anthropic.claude-haiku-5-5` |
| `SITE_BUCKET` / `BATCH_FUNCTION_NAME` | アプリ層 apply 後の出力 |

Environment secrets: `plan` / `production` それぞれに `AWS_ROLE_ARN`（ログで伏せ字になるよう secret にする。各ワークフローは `mask-aws-account-id: true` でアカウント ID も伏せる）。
Environment secrets（任意）: `ALERT_EMAILS`・`BUDGET_EMAILS` に `["you@example.com"]` 形式。

### 4. 初回デプロイの順序

1. Actions → **Publish batch image**（ECR に `<commit SHA>` で push）
2. `infra/app/release.auto.tfvars` の `image_tag` をその SHA に変更してコミット・push
3. Actions → **Terraform**（plan）で差分を確認 → （apply）→ `apply-approval` の承認
4. 「認証の設定」の手順で KVS にハッシュを投入し、未認証で 401・正しい資格情報で表示されることを確認
5. 出力の `site_bucket` / `batch_function_name` を GitHub 変数に設定し、Actions → **Deploy web**
6. 「Bearer Token の設定」の手順で SSM に X API のトークンを入れる
7. 必要なら Actions → **Run daily batch**（または次の定期実行を待つ）
8. `ALERT_EMAILS` を設定した場合、SNS の確認メールで購読を有効にする

ロールバックは `image_tag` を前の SHA に戻して apply（ECR には直近 15 個が残る）。ベースイメージ更新のため、定期的にイメージを再ビルドする。

### CloudFront の料金プラン

従量課金で作成する（定額プランの Terraform 対応は確認できなかった）。定額の Free プランをコンソールで適用する場合に関連付けられる Web ACL の差分は Terraform で無視する設定にしてある。
適用前に [条件](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html) を確認すること。

## 手動実行・ログ・失敗の確認

```bash
aws lambda invoke --function-name shift-digest-lambda-01 --invocation-type Event \
  --cli-binary-format raw-in-base64-out --payload '{}' /dev/null           # 実行（当日分を作り直す。X API の課金が発生する）
aws logs tail /aws/lambda/shift-digest-lambda-01 --since 1d
```

| 見るもの | 場所 |
|---|---|
| 最終正常更新 / 直近の実行結果 | 画面、`data/index.json`、`data/status/last-run.json` |
| X API の使用量・推定費用 | 画面の「取得状態」、`data/status/last-run.json` の `usage`、ログの `run completed` |
| 代表投稿の取得失敗 | `data/reports/<日付>.json` の `postsError`、ログの `post search failed` |
| AI の使用量・不採用の出力 | `stats.usage`、ログの `AI assessed` / `AI output partly rejected` |
| 失敗通知 | SNS メール（再試行後も失敗した場合） |

検証のために本番バッチを繰り返し起動しない（実行ごとに X API の課金が発生する）。

## 月額費用の目安と変動要因

目標は**小規模利用時の AWS インフラ費用 月 500 円以内（保証ではない）**。X API（既定で月 $63 程度が上限、「X API」の料金参照）と Bedrock は別枠。
単価は 2026-11-22 に AWS Price List API と公式料金ページで確認した値（USD）。為替・改定で変わる。

| 項目 | 単価 | 本構成の使用量 | 見込み |
|---|---|---|---|
| Lambda（東京） | $0.0000166667 / GB 秒、$0.20 / 100 万リクエスト | 512MB × 最大 15 分 × 30 回 ≒ 最大 13,500 GB 秒 | 最大 $0.23 |
| SSM Parameter Store（標準） | 追加料金なし（KMS の要求料金がかかる可能性） | パラメーター 1 つ・1 日 1 回読む | ほぼ 0 |
| CloudFront（日本） | 転送 $0.114 / GB、HTTPS $0.0120 / 1 万リクエスト。常時無料枠: 月 1TB・1,000 万リクエスト | 1 回の閲覧で 15 リクエスト前後・数百 KB | 自分 1 人なら無料枠内の見込み |
| CloudFront Functions（認証） | $0.10 / 100 万回。常時無料枠: 月 200 万回 | 1 回の閲覧で 15 回前後 | 無料枠内の見込み |
| KeyValueStore 読み取り | $0.03 / 100 万回。常時無料枠: 月 200 万回 | 認証 1 回ごとに 1 回 | 無料枠内の見込み（保存料金は未確認） |
| S3（東京） | 保存 $0.025 / GB 月、PUT $0.0047 / 1000、GET $0.00037 / 1000 | 数 MB。HTML・JSON はエッジでキャッシュしないため閲覧ごとに GET 数回 | 数円 |
| CloudWatch Logs（東京） | 取り込み $0.76 / GB、保存 $0.033 / GB 月 | 1 日数十 KB、保存 30 日 | 1 円未満 |
| ECR（東京） | $0.10 / GB 月 | イメージ 約 0.1〜0.2GB × 最大 15 個（レイヤー共有） | 数円〜30 円程度 |
| EventBridge Scheduler・SNS・IAM・Budgets | — | 月 30 回・失敗時のみ・予算 1 つ | ほぼ 0（各無料枠・条件は要確認） |

**Bedrock（別枠）**: 以下は RSS 版（1 日最大 30 記事・タイトルのみ）での見積もり。X 版は投稿本文（1 トレンド最大 10 件 × 280 字）を送るため入力トークンが増える。モデルを決めるときに AWS Price List で再見積もりする。

| モデル | 通常の想定（月） | 上限いっぱい（出力 2000 トークン × 3 回 × 30 日） |
|---|---|---|
| Claude Haiku 5.5（`jp.`） | 約 $0.05 | 約 $0.11 |
| Nova Lite | 約 $0.03 | 約 $0.06 |

変動要因: 閲覧回数（CloudFront・関数・S3 GET）、Lambda の実行時間、トレンド数・投稿数の設定、ログ量、イメージ数、モデル、為替。
**無料利用枠は契約により異なり、必ず使える前提にしない。同じアカウント（組織）の他システムと共有される。**
**予算通知（AWS Budgets）は通知だけで、支出を自動停止しない。** 予算はアカウント全体（Bedrock を含む）、既定は月 $5。

データの増加: `state/trends.json` は 30 日で古い評価・使用量を削除。日付別の `reports/` は削除しない（投稿本文は最新の日だけで、過去の日は数 KB 程度）。S3 の旧バージョンは 30 日で削除、ログは 30 日、ECR は 15 個まで。

## 停止・削除とデータ保護

| 目的 | 方法 |
|---|---|
| 定期実行だけ止める | `infra/app/schedule.auto.tfvars` の `schedule_enabled = false` で apply（2026-12-12 から停止中） |
| X API を止める | SSM のパラメーターを削除（実行は失敗し、前回のデータが表示され続ける）。Developer Console の支出上限でも止まる |
| AI を止める | `BEDROCK_MODEL_ID` を空にして apply（ルールベースに戻る） |
| 閲覧を止める | KVS の `basic-auth-sha256` を削除（全員 401） |
| アプリを全削除 | 下記（手元で、内容を確認してから） |

```bash
cd infra/app
aws s3 sync s3://<site_bucket>/data ./backup/data          # 残したいデータを退避
aws s3 sync s3://<internal_bucket> ./backup/internal
# バケットを空にする（バージョニング有効のため旧バージョンも。force_destroy は付けていない＝誤削除防止）
terraform plan -destroy -out=destroy.tfplan                 # 削除対象を確認
terraform apply destroy.tfplan && rm destroy.tfplan
```

- 過去のデータ（`data/`）と評価キャッシュ（`state/`）は S3 にしかない。localStorage の保存・非表示は各ブラウザーにしかない
- bootstrap の state バケットは `prevent_destroy`、ECR は中身があると削除できない。削除するときは state の退避を確認してから

## 以前の構成からの移行メモ

- 最初のコミット（`6cd8377`）は Azure 構成のニュース要約公開サイト、その後（未コミット時点）AWS 版の要約公開サイトに移行し、現在の「自分専用の推薦ダッシュボード」に変更した
- Azure の実リソース・state の有無は未確認（ユーザー確認事項）。GitHub の旧 Azure 用 Variables、GHCR の旧イメージ、旧構成で発行した API キーがあれば整理する
- 公開サイト版で作った S3 データ（`data/`）がある場合、形式が異なるため新しい形式で作り直される（旧データは表示されない）
- 2026-12 に「自分専用の RSS リーダー」から「X トレンドまとめ」に変更した。RSS の情報源設定（`config/sources.json`）・取得処理・手動リンクは削除。S3 に残る RSS 版の `feed.json`・`reports/` は画面から使われない（不要なら手動で削除）

## 未実装・制約

RSS・他の情報源、メディア（画像・動画）の表示、投稿の削除の個別検知（Compliance API）、ユーザー単位のトレンド（personalized trends）、
既読の機能、保存等の端末間同期・DB、ログイン機能（Basic 認証のみ）、MFA、コメント、管理画面、全文検索、通知（失敗通知以外）は実装していない。独自ドメインなし。
