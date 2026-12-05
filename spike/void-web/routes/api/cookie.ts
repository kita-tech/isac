import { defineHandler } from 'void';
import { env } from 'void/env';
import { getSignedCookie, setSignedCookie } from 'hono/cookie';
import { COOKIE_NAME } from '../../server/session';

// POST: Set-Cookie を返す。GET: 次のリクエストで読めるか。
export const POST = defineHandler(async (c) => {
  await setSignedCookie(c, COOKIE_NAME, 'spike-value', env.SESSION_SECRET, {
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    path: '/',
  });
  return c.json({ set: true });
});

export const GET = defineHandler(async (c) => {
  const v = await getSignedCookie(c, env.SESSION_SECRET, COOKIE_NAME);
  return { value: v ?? null, secretLength: env.SESSION_SECRET.length };
});
