// ログインした人の画面の共通の枠: ヘッダ（利用者・ログアウト）と、共有の管理者キーの帯・認証なしの帯。
// 最初に GET /api/session でセッションを確かめ、401 ならログイン画面へ移る。中の画面は useSession() でログインしている人を読む。
import * as React from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ApiError, fetchJson } from '@/lib/api';
import type { SessionInfo } from '@/lib/types';

/** 共有の管理者キー（ADMIN_API_KEY）でログインしているときの帯の文言。 */
export const SHARED_ADMIN_KEY_NOTICE =
  '共有の管理者キーで操作中です。監査ログに個人が残りません。自分の管理者ユーザーを作ってください';

/** 認証なしの Memory Service にキーなしで入っているときの帯の文言。 */
export const NO_AUTH_NOTICE =
  '認証なしの Memory Service につないでいます（手元の確認用）。誰でも管理者として操作できます';

const SessionContext = React.createContext<SessionInfo | null>(null);

/** ログインしている人（AppShell の中でだけ使う）。 */
export function useSession(): SessionInfo {
  const s = React.useContext(SessionContext);
  if (!s) throw new Error('useSession は AppShell の中で使ってください');
  return s;
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const [session, setSession] = React.useState<SessionInfo | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    fetchJson<SessionInfo>('/api/session')
      .then(setSession)
      .catch((e: unknown) => {
        // 401 はログイン画面へ移る途中なので、何も出さない
        if (e instanceof ApiError && e.status === 401) return;
        setError(e instanceof Error ? e.message : String(e));
      });
  }, []);

  async function onLogout() {
    try {
      await fetchJson('/api/logout', { method: 'POST' }, () => {});
    } catch {
      // ログアウトに失敗しても、ログイン画面に移る（クッキーは期限で切れる）
    }
    window.location.assign('/login');
  }

  return (
    <div className="min-h-screen bg-muted/30">
      <header className="border-b bg-background">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3">
          <div className="flex flex-wrap items-center gap-4">
            <a href="/" className="font-semibold">
              ISAC 管理画面
            </a>
            {/* 管理者のメニューは全体の管理者だけに出す（それ以外の人には経路も出さない） */}
            {session?.isAdmin && (
              <nav className="flex flex-wrap gap-3 text-sm" data-testid="admin-nav">
                <a href="/" className="text-muted-foreground hover:text-foreground">
                  記憶
                </a>
                <a href="/admin/users" className="text-muted-foreground hover:text-foreground">
                  ユーザー
                </a>
                <a href="/admin/transfer" className="text-muted-foreground hover:text-foreground">
                  エクスポート・インポート
                </a>
              </nav>
            )}
          </div>
          {session && (
            <div className="flex items-center gap-3 text-sm">
              <span data-testid="current-user">{session.userId}</span>
              {session.isAdmin && <Badge variant="secondary">管理者</Badge>}
              {/* キーなしのセッションでは出さない（押しても、すぐにまたキーなしで入り直すため） */}
              {!session.noAuth && (
                <Button variant="outline" size="sm" onClick={onLogout}>
                  ログアウト
                </Button>
              )}
            </div>
          )}
        </div>
      </header>
      {session?.isSharedAdminKey && (
        <div className="mx-auto max-w-6xl px-4 pt-4">
          <Alert variant="warning" data-testid="shared-admin-key-notice">
            <AlertDescription>{SHARED_ADMIN_KEY_NOTICE}</AlertDescription>
          </Alert>
        </div>
      )}
      {session?.noAuth && (
        <div className="mx-auto max-w-6xl px-4 pt-4">
          <Alert variant="warning" data-testid="no-auth-notice">
            <AlertDescription>{NO_AUTH_NOTICE}</AlertDescription>
          </Alert>
        </div>
      )}
      <main className="mx-auto max-w-6xl px-4 py-6">
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : session ? (
          <SessionContext.Provider value={session}>{children}</SessionContext.Provider>
        ) : (
          <p className="text-muted-foreground text-sm">読み込み中…</p>
        )}
      </main>
    </div>
  );
}
