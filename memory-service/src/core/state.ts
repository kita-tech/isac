// プロセスの中だけで持つ状態（docs/DESIGN_memory_service_ts.md §8）。Cloudflare では実行環境ごとに別々で、長くは残らない。

let startTimeMs: number | null = null;

/**
 * 起動してからの秒数（小数 1 桁）。最初に呼ばれた時点を起動の時刻とする。
 * Cloudflare Workers では、リクエストの外（モジュールの読み込み時）の Date.now() が 0 を返すので、読み込み時には取らない。
 */
export function uptimeSeconds(): number {
  if (startTimeMs === null) startTimeMs = Date.now();
  return Math.round((Date.now() - startTimeMs) / 100) / 10;
}

export interface CandidatePressure {
  count: number;
  cap: number;
  reached: boolean;
  at: string;
}

/** 種類（search / context:global など）ごとの、上限に近づいた最新の記録。/health で返す（プロジェクト名は載せない） */
export const candidatePressure: Record<string, CandidatePressure> = {};
const loggedAt = new Map<string, number>();
const LOG_INTERVAL_MS = 3600 * 1000;

/**
 * 照合にかけた候補の数が上限に近ければ記録し、ログに警告を出す（同じ種類は 1 時間に 1 回）。
 * 上限ちょうどなら、それより古い・重要度の低い記憶は照合されていない。detail（プロジェクト ID など）はログにだけ出す。
 */
export function noteCandidates(kind: string, count: number, cap: number, warnRatio: number, detail = ""): void {
  if (cap <= 0 || count < cap * warnRatio) return;
  const reached = count >= cap;
  candidatePressure[kind] = { count, cap, reached, at: new Date().toISOString().slice(0, 19) };
  const now = Date.now();
  if (now - (loggedAt.get(kind) ?? 0) >= LOG_INTERVAL_MS) {
    loggedAt.set(kind, now);
    console.warn(`照合の候補が上限に${reached ? "達した（これより古い・重要度の低い記憶は照合されていない）" : "近い"}: ${kind} ${count}/${cap}${detail ? ` (${detail})` : ""}`);
  }
}

const rateLimitStore = new Map<string, number[]>();

/** 回数制限（identifier ごとに、windowSeconds 秒の間に limit 回まで）。超えていれば false */
export function checkRateLimit(identifier: string, limit: number, windowSeconds: number): boolean {
  const now = Date.now() / 1000;
  const recent = (rateLimitStore.get(identifier) ?? []).filter((t) => t > now - windowSeconds);
  if (recent.length >= limit) {
    rateLimitStore.set(identifier, recent);
    return false;
  }
  recent.push(now);
  rateLimitStore.set(identifier, recent);
  return true;
}
