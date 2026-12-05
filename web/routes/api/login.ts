// POST /api/login（本文 { apiKey }）。本体は server/auth.ts
import { defineHandler } from 'void';
import { login } from '../../server/auth';
import { webEnvFrom } from '../../server/runtime-env';

export const POST = defineHandler((c) => login(c.req.raw, webEnvFrom(c.env)));
