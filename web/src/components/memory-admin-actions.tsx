// 記憶の詳細の、管理者だけの操作（編集・廃止／復元・削除）。
// 詳細の画面は、全体の管理者（GET /me の is_admin）のときだけこれを出す。権限は Memory Service が判定し、403 などはそのまま文にして出す。
import * as React from 'react';
import { errorText } from '@/components/admin-only';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { memorySend } from '@/lib/api';
import type { Memory } from '@/lib/types';

/** 削除の確認ダイアログの文言。 */
export const DELETE_MEMORY_CONFIRM = 'この記憶と上書き前の版を完全に消します。元に戻せません';

export function MemoryAdminActions({ memory, onChanged }: { memory: Memory; onChanged: () => void }) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const path = `/memory/${encodeURIComponent(memory.id)}`;

  async function setDeprecated(deprecated: boolean) {
    setBusy(true);
    setError(null);
    try {
      await memorySend('PATCH', `${path}/deprecate`, { deprecated });
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function onDelete() {
    setBusy(true);
    setError(null);
    try {
      await memorySend('DELETE', path);
      window.location.assign('/');
    } catch (e) {
      setConfirmDelete(false);
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap justify-end gap-2">
        <Button asChild variant="outline" size="sm">
          <a href={`/admin/memories/${encodeURIComponent(memory.id)}/edit`}>編集</a>
        </Button>
        {memory.deprecated ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setDeprecated(false)}>
            復元
          </Button>
        ) : (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setDeprecated(true)}>
            廃止
          </Button>
        )}
        <Button variant="destructive" size="sm" disabled={busy} onClick={() => setConfirmDelete(true)}>
          削除
        </Button>
      </div>
      {error && (
        <Alert variant="destructive" className="max-w-sm" data-testid="admin-action-error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        closable={!busy}
        title="記憶を削除しますか"
        description={DELETE_MEMORY_CONFIRM}
        testId="delete-memory-dialog"
        footer={
          <>
            <Button variant="outline" disabled={busy} onClick={() => setConfirmDelete(false)}>
              やめる
            </Button>
            <Button variant="destructive" disabled={busy} onClick={onDelete}>
              完全に削除する
            </Button>
          </>
        }
      >
        <p className="font-mono text-xs break-all">{memory.id}</p>
      </Dialog>
    </div>
  );
}
