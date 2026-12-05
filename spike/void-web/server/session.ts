/** Cookie の値を作る/読むだけの純粋な関数（Vitest の確認用）。 */
export const COOKIE_NAME = 'isac_session';

export function readCookie(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}
