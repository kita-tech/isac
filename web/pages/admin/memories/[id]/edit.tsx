// 記憶の編集（管理者だけ）。変えた項目（本文・要約・カテゴリ・タグ・重要度）だけを PATCH /memory/{id} に送る。
import * as React from 'react';
import { useParams } from '@void/react';
import { AdminOnly, ErrorAlert, errorText } from '@/components/admin-only';
import { AppShell } from '@/components/app-shell';
import { MemoryFormView } from '@/components/memory-form-view';
import { memoryGet, memorySend } from '@/lib/api';
import { formFromMemory, patchBody } from '@/lib/memory-form';
import type { Memory } from '@/lib/types';

export default function EditMemoryPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <AppShell>
      <AdminOnly>
        <EditMemory id={id} />
      </AdminOnly>
    </AppShell>
  );
}

function EditMemory({ id }: { id: string }) {
  const [memory, setMemory] = React.useState<Memory | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const detailHref = `/memories/${encodeURIComponent(id)}`;

  React.useEffect(() => {
    memoryGet<Memory>(`/memory/${encodeURIComponent(id)}`)
      .then(setMemory)
      .catch((e: unknown) => setError(errorText(e)));
  }, [id]);

  if (error) return <ErrorAlert message={error} />;
  if (!memory) return <p className="text-muted-foreground text-sm">読み込み中…</p>;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold">記憶を編集する</h1>
        <p className="text-muted-foreground font-mono text-xs">{memory.id}</p>
      </div>
      <MemoryFormView
        mode="edit"
        initial={formFromMemory(memory)}
        original={memory}
        submitLabel="保存する"
        cancelHref={detailHref}
        onSubmit={async (form) => {
          const body = patchBody(memory, form);
          if (!body) throw new Error('変更がありません');
          await memorySend('PATCH', `/memory/${encodeURIComponent(memory.id)}`, body);
          window.location.assign(detailHref);
        }}
      />
    </div>
  );
}
