import { env } from 'void/env';

/** Memory Service の /health を、環境変数の URL に fetch して返す。 */
export async function fetchHealth(base: string = env.MEMORY_SERVICE_URL): Promise<unknown> {
  const res = await fetch(new URL('/health', base));
  return { status: res.status, body: await res.json() };
}
