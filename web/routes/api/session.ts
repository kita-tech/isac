// GET /api/session（ログインしている人の情報。キーは返さない）。本体は server/auth.ts
import { defineHandler } from 'void';
import { getSessionInfo } from '../../server/auth';
import { webEnvFrom } from '../../server/runtime-env';

export const GET = defineHandler((c) => getSessionInfo(c.req.raw, webEnvFrom(c.env)));
