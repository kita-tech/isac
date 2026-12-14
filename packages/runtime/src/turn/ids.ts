// セッション参照・経路の索引・鍵の指紋・印の取り直し。状態の置き場所に使う識別子だけを作る。
import { createHash, createHmac } from "node:crypto";

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

/** セッション参照。接続先・認証主体・projectId・agent・sessionId の順の配列の SHA-256（小文字 16 進）。 */
export function sessionRef(p: { url: string; principal: string; projectId: string; agent: string; sessionId: string }): string {
  return sha256(JSON.stringify([p.url, p.principal, p.projectId, p.agent, p.sessionId]));
}

/** 同じ接続先・認証主体の印をまとめる鍵。 */
export function principalKey(p: { url: string; principal: string }): string {
  return sha256(JSON.stringify([p.url, p.principal]));
}

/** 経路の索引。agent + "\n" + sessionId の SHA-256。 */
export function routeIndex(agent: string, sessionId: string): string {
  return sha256(agent + "\n" + sessionId);
}

/** API キーの指紋（塩つき HMAC）。鍵が無ければ "none"。生の鍵は残さない。 */
export function keyFingerprint(salt: Buffer, apiKey: string | null): string {
  if (apiKey === null) return "none";
  return createHmac("sha256", salt).update(apiKey, "utf8").digest("hex");
}

/** 予約済みの印と重ならない値を最大 16 回まで取り直す。すべて重なれば null。 */
export function pickTurn(random8: () => string, taken: ReadonlySet<string>): string | null {
  for (let i = 0; i < 16; i++) {
    const t = random8();
    if (!taken.has(t)) return t;
  }
  return null;
}
