// 管理者の画面の中身を、全体の管理者（ログインしたときの GET /me の is_admin）だけに出す。
// 管理者でない人が URL を直接開いたら「権限がありません」を出す（Memory Service も 403 を返すが、画面も出さない）。
import type * as React from 'react';
import { useSession } from '@/components/app-shell';
import { Alert, AlertDescription } from '@/components/ui/alert';

export const NO_PERMISSION = '権限がありません';

export function AdminOnly({ children }: { children: React.ReactNode }) {
  const session = useSession();
  if (!session.isAdmin) {
    return (
      <Alert variant="destructive" data-testid="no-permission">
        <AlertDescription>{NO_PERMISSION}</AlertDescription>
      </Alert>
    );
  }
  return <>{children}</>;
}

/** エラーの文を出す（無ければ何も出さない）。 */
export function ErrorAlert({ message, testId }: { message: string | null; testId?: string }) {
  if (!message) return null;
  return (
    <Alert variant="destructive" data-testid={testId ?? 'error'}>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

/** 例外を画面に出す文にする。 */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
