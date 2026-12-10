// 記憶の作成（管理者だけ）。POST /store に category と tags を必ず送る。
import * as React from 'react';
import { AdminOnly } from '@/components/admin-only';
import { AppShell } from '@/components/app-shell';
import { MemoryFormView } from '@/components/memory-form-view';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { memorySend } from '@/lib/api';
import { actionableWarnings, EMPTY_MEMORY_FORM, storeBody } from '@/lib/memory-form';

type StoreResponse = { id: string; warnings?: string[] };

export default function NewMemoryPage() {
  return (
    <AppShell>
      <AdminOnly>
        <NewMemory />
      </AdminOnly>
    </AppShell>
  );
}

function NewMemory() {
  // 保存できたが Memory Service が注意を返したときは、移らずに注意と記憶へのリンクを出す
  const [stored, setStored] = React.useState<StoreResponse | null>(null);

  if (stored) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-xl font-semibold">記憶を作りました</h1>
        <Alert variant="warning" data-testid="store-warnings">
          <AlertDescription>
            <ul className="list-disc pl-5">
              {(stored.warnings ?? []).map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
        <a className="underline" href={`/memories/${encodeURIComponent(stored.id)}`}>
          作った記憶を見る
        </a>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-semibold">記憶を作る</h1>
      <MemoryFormView
        mode="create"
        initial={EMPTY_MEMORY_FORM}
        submitLabel="作る"
        cancelHref="/"
        onSubmit={async (form) => {
          const res = await memorySend<StoreResponse>('POST', '/store', storeBody(form));
          const warnings = actionableWarnings(res.warnings);
          if (warnings.length > 0) setStored({ ...res, warnings });
          else window.location.assign(`/memories/${encodeURIComponent(res.id)}`);
        }}
      />
    </div>
  );
}
