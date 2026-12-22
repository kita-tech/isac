// 起動時に固定する設定と本人、呼び出しごとの照らし直し。失敗の文に URL・鍵・ID・パスを入れない。
import { realpathSync, statSync } from "node:fs";
import type { Client } from "../../client/src/client";
import { IsacError } from "../../client/src/errors";
import { resolveConfig, type ConfigFs, type ResolvedConfig } from "../../runtime/src/config";

export type Env = Record<string, string | undefined>;
export type Principal = { userId: string; teamId: string | null; sharedAdmin: boolean | null };
export type Fixed = { config: ResolvedConfig; projectDir: string; principal: Principal };
/** close が真なら、呼び手はその場で接続を終わらせる。 */
export type Check = { ok: true } | { ok: false; error: IsacError; close: boolean };

type Me = Awaited<ReturnType<Client["me"]>>;

const toPrincipal = (me: Me): Principal => ({ userId: me.user_id, teamId: me.team_id, sharedAdmin: me.is_shared_admin_key });
const samePrincipal = (a: Principal, b: Principal): boolean =>
  a.userId === b.userId && a.teamId === b.teamId && a.sharedAdmin === b.sharedAdmin;
const changed = (what: string): Check =>
  ({ ok: false, error: new IsacError("DENIED", `${what}が起動時から変わりました。接続し直してください`), close: true });

/** 固定するプロジェクトの場所を実体パスで返す。後でリンク先が変わっても動かない。ディレクトリでなければ CONFIG。 */
export function resolveProjectDir(arg: string | null, cwd: string): string {
  try {
    // JS 版の realpathSync は、Node の版によって、リンクをたどる前や途中が無くても .. を文字の上で消す。OS の解決に任せる
    const real = realpathSync.native(arg ?? cwd);
    if (statSync(real).isDirectory()) return real;
  } catch { /* 無い・たどれない */ }
  throw new IsacError("CONFIG", "プロジェクトのディレクトリを使えません");
}

/** .isac.yaml でプロジェクトが決まる設定だけを返す。default_project には落とさず CONFIG。 */
export function loadLocal(env: Env, projectDir: string, fs: ConfigFs): ResolvedConfig {
  const config = resolveConfig(env, projectDir, fs);
  if (config.projectSource !== "local") throw new IsacError("CONFIG", "プロジェクトの .isac.yaml に project_id が必要です");
  return config;
}

/** 設定を読み直し、固定した接続先・鍵・プロジェクトと照らす。違い（DENIED）も解決の失敗（CONFIG）も閉じる。 */
export function checkLocal(fixed: Fixed, env: Env, fs: ConfigFs): Check {
  let now: ResolvedConfig;
  try {
    now = loadLocal(env, fixed.projectDir, fs);
  } catch (e) {
    if (e instanceof IsacError) return { ok: false, error: e, close: true };
    throw e;
  }
  const { baseUrl, apiKey, projectId } = fixed.config;
  if (now.baseUrl === baseUrl && now.apiKey === apiKey && now.projectId === projectId) return { ok: true };
  return changed("設定");
}

/** /me から、固定して比べる 3 項目を取る。/me の無い古いサービス（404）は UNSUPPORTED。 */
export async function fetchPrincipal(client: Client): Promise<Principal> {
  try {
    return toPrincipal(await client.me());
  } catch (e) {
    if (e instanceof IsacError && e.code === "NOT_FOUND") {
      throw new IsacError("UNSUPPORTED", "接続先の Memory Service が /me に対応していません");
    }
    throw e;
  }
}

/** /me を呼び、固定した本人と照らす。違いと 401・403 は閉じる。ほかの失敗は一時的なものがあるので閉じない。 */
export async function checkPrincipal(fixed: Fixed, client: Client): Promise<Check> {
  try {
    return samePrincipal(await fetchPrincipal(client), fixed.principal) ? { ok: true } : changed("認証の主体");
  } catch (e) {
    if (e instanceof IsacError) return { ok: false, error: e, close: e.code === "AUTH" || e.code === "DENIED" };
    throw e;
  }
}

/**
 * me() だけを包む（execute が内部で呼ぶ /me も見張るため）。
 * 固定した本人と違えば、値を返す前に onChange を同期で呼ぶ。戻り値と例外は変えない。
 */
export function watchPrincipal(client: Client, fixed: Fixed, onChange: () => void): Client {
  return {
    ...client,
    me: async () => {
      const me = await client.me();
      if (!samePrincipal(toPrincipal(me), fixed.principal)) onChange();
      return me;
    },
  };
}
