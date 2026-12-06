import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import type { BatchEnv } from "../config";

/**
 * X API の Bearer Token を読む。値はログ・例外メッセージに出さない。
 * - Lambda: SSM Parameter Store の SecureString（X_BEARER_TOKEN_PARAM）。値はユーザーが CLI で直接入れる（Terraform・Git に置かない）
 * - ローカル: .env の X_BEARER_TOKEN
 */
export async function loadBearerToken(env: BatchEnv, client?: Pick<SSMClient, "send">): Promise<string> {
  if (env.X_BEARER_TOKEN_PARAM) {
    const ssm = client ?? new SSMClient({ region: env.AWS_REGION });
    let value: string | undefined;
    try {
      const res = await ssm.send(new GetParameterCommand({ Name: env.X_BEARER_TOKEN_PARAM, WithDecryption: true }));
      value = res.Parameter?.Value;
    } catch (e) {
      // SDK のエラー名だけを出す（値は含まれないが、念のためメッセージ全体は出さない）
      throw new Error(`could not read the X bearer token parameter (${e instanceof Error ? e.name : "error"})`);
    }
    if (!value || value.trim() === "" || value.trim() === "unset") throw new Error("the X bearer token parameter is empty");
    return value.trim();
  }
  if (env.X_BEARER_TOKEN) return env.X_BEARER_TOKEN.trim();
  throw new Error("X bearer token is not configured (set X_BEARER_TOKEN_PARAM or X_BEARER_TOKEN)");
}
