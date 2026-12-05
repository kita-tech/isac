// Memory Service への中継 /api/m/*（許す経路は server/proxy.ts の PROXY_ALLOWLIST）
import { defineHandler } from 'void';
import { proxyToMemory } from '../../../server/proxy';
import { webEnvFrom } from '../../../server/runtime-env';

const handler = defineHandler((c) => proxyToMemory(c.req.raw, webEnvFrom(c.env)));

export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
