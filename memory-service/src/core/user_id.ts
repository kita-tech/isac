// 新しく作る利用者の ID（メールアドレスの形）。将来のメールの疎通確認の準備として、ID をそのまま宛先に使えるようにする。
// 検査は緩くする（厳密な検査は本物のアドレスを誤って断る危険の方が大きい。届くかは疎通確認で見る）。
// 管理画面（web/src/lib/users.ts）にも同じ検査がある。変えるときは両方を合わせる。
import { MAX_ID_LENGTH } from "./constants";
import { pyLen } from "./py";

/** ローカル部に空白と @ なし、ドメインは . で区切った 2 つ以上の空でないラベル */
export const EMAIL_ID_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

/** 前後の空白を除き、小文字にそろえる（大文字違いで別の利用者にならないように） */
export function normalizeUserId(raw: string): string {
  return raw.trim().toLowerCase();
}

/** 正規化した ID が、メールアドレスの形で長さの上限に収まるか */
export function isEmailUserId(id: string): boolean {
  return pyLen(id) <= MAX_ID_LENGTH && EMAIL_ID_RE.test(id);
}
