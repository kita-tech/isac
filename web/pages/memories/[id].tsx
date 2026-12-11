// 記憶の詳細: 見出し・本文・要約・分類・メタデータ・出どころ・上書き前の版。管理者の操作は MemoryAdminActions（管理者のときだけ）。
import * as React from 'react';
import { useParams } from '@void/react';
import { AppShell, useSession } from '@/components/app-shell';
import { MemoryAdminActions } from '@/components/memory-admin-actions';
import { SceneList } from '@/components/scene-list';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { memoryGet } from '@/lib/api';
import { formatDateTime, labelOf, SCOPE_LABELS, TYPE_LABELS } from '@/lib/labels';
import type { Memory, Revision, RevisionList } from '@/lib/types';

export default function MemoryDetailPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <AppShell>
      <MemoryDetail id={id} />
    </AppShell>
  );
}

function MemoryDetail({ id }: { id: string }) {
  const session = useSession();
  const [memory, setMemory] = React.useState<Memory | null>(null);
  const [revisions, setRevisions] = React.useState<Revision[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [revisionError, setRevisionError] = React.useState<string | null>(null);
  const [reloadKey, setReloadKey] = React.useState(0);

  React.useEffect(() => {
    let cancelled = false;
    const path = `/memory/${encodeURIComponent(id)}`;
    setError(null);
    memoryGet<Memory>(path)
      .then((m) => !cancelled && setMemory(m))
      .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    memoryGet<RevisionList>(`${path}/revisions`)
      .then((r) => !cancelled && setRevisions(r.revisions ?? []))
      .catch((e: unknown) => !cancelled && setRevisionError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [id, reloadKey]);

  if (error) {
    return (
      <div className="flex flex-col gap-4">
        <BackLink />
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      </div>
    );
  }
  if (!memory) return <p className="text-muted-foreground text-sm">読み込み中…</p>;

  return (
    <div className="flex flex-col gap-6">
      <BackLink />
      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2 text-lg">
            <span>記憶の詳細</span>
            {memory.deprecated && <Badge variant="destructive">廃止</Badge>}
            {memory.review_flag && <Badge variant="outline">要確認</Badge>}
            {memory.provisional && <Badge variant="outline">暫定</Badge>}
          </CardTitle>
          <CardDescription className="font-mono text-xs">{memory.id}</CardDescription>
          {session.isAdmin && (
            <CardAction>
              <MemoryAdminActions memory={memory} onChanged={() => setReloadKey((k) => k + 1)} />
            </CardAction>
          )}
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          {memory.deprecated && (
            <Alert>
              <AlertDescription>
                この記憶は廃止されています。
                {memory.superseded_by && (
                  <span>
                    後継:{' '}
                    <a className="underline" href={`/memories/${encodeURIComponent(memory.superseded_by)}`}>
                      {memory.superseded_by}
                    </a>
                  </span>
                )}
              </AlertDescription>
            </Alert>
          )}
          {memory.review_flag && (
            <Alert>
              <AlertDescription>要確認: {memory.review_reason || '（理由なし）'}</AlertDescription>
            </Alert>
          )}
          <Section title="見出し">
            <p className="text-sm" data-testid="memory-headline">{memory.headline || '—'}</p>
          </Section>
          <Section title="本文">
            <pre className="bg-muted/50 rounded-md p-3 text-sm break-words whitespace-pre-wrap" data-testid="memory-content">
              {memory.content}
            </pre>
          </Section>
          <Section title="要約">
            <p className="text-sm whitespace-pre-wrap">{memory.summary || '—'}</p>
          </Section>
          <Section title="分類">
            <Fields
              rows={[
                ['スコープ', labelOf(SCOPE_LABELS, memory.scope)],
                ['スコープの ID', memory.scope_id ?? '—'],
                ['種類', labelOf(TYPE_LABELS, memory.type)],
                ['場面', <SceneList memory={memory} blank="—" />],
                ['カテゴリ', memory.category ?? '—'],
                [
                  'タグ',
                  memory.tags.length ? (
                    <div className="flex flex-wrap gap-1">
                      {memory.tags.map((t) => (
                        <Badge key={t} variant="secondary">
                          {t}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    '—'
                  ),
                ],
                ['重要度', String(memory.importance)],
                ['有効期限', formatDateTime(memory.expires_at)],
              ]}
            />
          </Section>
          <Section title="出どころ">
            <Fields
              rows={[
                ['出どころ（source）', memory.source ?? '—'],
                ['根拠の場所（source_ref）', memory.source_ref ?? '—'],
                ['セッション', memory.session_id ?? '—'],
                ['キー（key）', memory.key ?? '—'],
                ['作成者', memory.created_by ?? '—'],
                ['作成日時', formatDateTime(memory.created_at)],
                ['版', String(memory.revision)],
              ]}
            />
          </Section>
          <Section title="メタデータ">
            <pre className="bg-muted/50 rounded-md p-3 text-xs break-words whitespace-pre-wrap">
              {JSON.stringify(memory.metadata ?? {}, null, 2)}
            </pre>
          </Section>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>上書き前の版</CardTitle>
          <CardDescription>古い順。今の版は含みません。</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {revisionError && (
            <Alert variant="destructive">
              <AlertDescription>{revisionError}</AlertDescription>
            </Alert>
          )}
          {!revisionError && revisions === null && <p className="text-muted-foreground text-sm">読み込み中…</p>}
          {revisions && revisions.length === 0 && (
            <p className="text-muted-foreground text-sm" data-testid="no-revisions">
              上書きされたことはありません
            </p>
          )}
          {revisions?.map((r) => (
            <div key={r.revision} className="rounded-md border p-3" data-testid="revision">
              <p className="text-muted-foreground mb-2 text-xs">
                版 {r.revision}・{formatDateTime(r.changed_at)}・変更した人: {r.changed_by ?? '—'}
              </p>
              <pre className="text-sm break-words whitespace-pre-wrap">{r.content}</pre>
              <p className="text-muted-foreground mt-2 text-xs">
                カテゴリ: {r.category ?? '—'}・タグ: {r.tags.length ? r.tags.join(', ') : '—'}・重要度: {r.importance}
                {r.summary && `・要約: ${r.summary}`}
              </p>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

function BackLink() {
  return (
    <a href="/" className="text-muted-foreground text-sm hover:underline" onClick={(e) => {
      // 一覧から来たなら、ブラウザの戻ると同じにする（絞り込みとページを保つ）
      const ref = document.referrer ? new URL(document.referrer) : null;
      if (ref && ref.origin === window.location.origin && ref.pathname === '/' && window.history.length > 1) {
        e.preventDefault();
        window.history.back();
      }
    }}>
      ← 一覧へ戻る
    </a>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Fields({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[10rem_1fr] gap-x-4 gap-y-2 text-sm">
      {rows.map(([k, v]) => (
        <React.Fragment key={k}>
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="break-all">{v}</dd>
        </React.Fragment>
      ))}
    </dl>
  );
}
