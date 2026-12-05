// 経路（routes/）で使う設定を、Void の環境変数（void/env）と Cloudflare の binding から作る。
// テストでは読み込まない（void/env は Worker の中でだけ意味がある）。
import { env } from 'void/env';
import type { Fetcher, WebEnv } from './memory';

/** 経路のコンテキスト（c.env）から WebEnv を作る。SESSION_SECRET が無ければ空文字（使う側が 500 にする）。 */
export function webEnvFrom(cloudEnv: unknown): WebEnv {
  return {
    SESSION_SECRET: env.SESSION_SECRET ?? '',
    MEMORY_SERVICE_URL: env.MEMORY_SERVICE_URL,
    // 本番で Service Binding を設定したときだけ在る（void.config.ts の注記を参照）
    MEMORY_SERVICE: (cloudEnv as { MEMORY_SERVICE?: Fetcher } | undefined)?.MEMORY_SERVICE,
  };
}
