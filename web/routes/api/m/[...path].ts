// Memory Service への中継 /api/m/*（許す経路は server/proxy.ts の PROXY_ALLOWLIST）
import { defineHandler } from 'void';
import { env } from 'void/env';
import type { Fetcher, WebEnv } from '../../../server/memory';
import { proxyToMemory } from '../../../server/proxy';

const handler = defineHandler((c) => {
  const webEnv: WebEnv = {
    SESSION_SECRET: env.SESSION_SECRET ?? '',
    MEMORY_SERVICE_URL: env.MEMORY_SERVICE_URL,
    // 本番で Service Binding を設定したときだけ在る（void.config.ts の注記を参照）
    MEMORY_SERVICE: (c.env as { MEMORY_SERVICE?: Fetcher } | undefined)?.MEMORY_SERVICE,
  };
  return proxyToMemory(c.req.raw, webEnv);
});

export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
