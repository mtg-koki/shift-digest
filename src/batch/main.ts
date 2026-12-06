import { runFromEnv } from "./bootstrap";

/**
 * バッチのローカル実行用 CLI（Lambda では lambda.ts の handler を使う）。
 *   --offline   架空の X で実行（ネットワーク・トークン・AI 不要。AI は AI_PROVIDER の設定に従う）
 * 実際の X API を使う場合は .env に X_BEARER_TOKEN と X_WOEID を書く（.env は git 管理外）。
 * 終了コード: 0=成功/スキップ, 1=失敗
 */
async function main() {
  const args = process.argv.slice(2);
  const outcome = await runFromEnv({ offline: args.includes("--offline") });
  process.exitCode = outcome.status === "failed" ? 1 : 0;
}

main().catch((e) => {
  // 認証情報等を出さないよう、メッセージのみ出力する
  console.error(JSON.stringify({ msg: "batch crashed", error: e instanceof Error ? e.message : String(e) }));
  process.exitCode = 1;
});
