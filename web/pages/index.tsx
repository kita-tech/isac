// 記憶の一覧: 絞り込み（プロジェクト・スコープ・種類・カテゴリ・タグ・廃止済みを含む・キーワード）、新しい順、ページ送り。
// 絞り込みは画面の URL に持つ（詳細から戻ったときや再読み込みで同じ一覧に戻る）。読める範囲は Memory Service が決める。
import * as React from 'react';
import { AppShell, useSession } from '@/components/app-shell';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { memoryGet } from '@/lib/api';
import {
  EMPTY_FILTERS,
  type Filters,
  filtersFromSearch,
  filtersToSearch,
  memoriesPath,
  PAGE_SIZE,
} from '@/lib/filters';
import { SCOPE_LABELS, TYPE_LABELS } from '@/lib/labels';
import { DateTimeLines } from '@/components/date-time';
import type { Categories, Memory, MemoryList, Project } from '@/lib/types';

export default function MemoriesPage() {
  return (
    <AppShell>
      <MemoryListView />
    </AppShell>
  );
}

function preview(m: Memory): string {
  const text = (m.summary || m.content).replace(/\s+/g, ' ').trim();
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

function MemoryListView() {
  const session = useSession();
  // applied: 一覧に出している絞り込み（URL と同じ）。form: 入力中の値
  const [applied, setApplied] = React.useState<Filters | null>(null);
  const [form, setForm] = React.useState<Filters>(EMPTY_FILTERS);
  const [list, setList] = React.useState<MemoryList | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [projects, setProjects] = React.useState<Project[]>([]);
  const [categories, setCategories] = React.useState<string[]>([]);

  // 最初の表示と、ブラウザの戻る・進むで、URL から絞り込みを読む
  React.useEffect(() => {
    const read = () => {
      const f = filtersFromSearch(window.location.search);
      setApplied(f);
      setForm(f);
    };
    read();
    window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, []);

  // 絞り込みの選択肢（失敗しても一覧は出す）
  React.useEffect(() => {
    memoryGet<Project[]>('/projects')
      .then((p) => setProjects(Array.isArray(p) ? p : []))
      .catch(() => setProjects([]));
    memoryGet<Categories>('/categories')
      .then((c) => setCategories(c.categories ?? []))
      .catch(() => setCategories([]));
  }, []);

  React.useEffect(() => {
    if (!applied) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    memoryGet<MemoryList>(memoriesPath(applied))
      .then((l) => {
        if (!cancelled) setList(l);
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setList(null);
          setError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applied]);

  function apply(f: Filters) {
    const url = window.location.pathname + filtersToSearch(f);
    window.history.pushState(null, '', url);
    setApplied(f);
    setForm(f);
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    apply({ ...form, offset: 0 });
  }

  const set = <K extends keyof Filters>(key: K, value: Filters[K]) => setForm((f) => ({ ...f, [key]: value }));

  // 選んでいるプロジェクトが一覧に無くても（URL で直接指定したとき）選択肢に残す
  const projectIds = projects.map((p) => p.project_id);
  if (form.project && !projectIds.includes(form.project)) projectIds.unshift(form.project);
  const categoryOptions = [...categories];
  if (form.category && !categoryOptions.includes(form.category)) categoryOptions.unshift(form.category);

  const from = list && list.count > 0 ? (applied?.offset ?? 0) + 1 : 0;
  const to = list ? (applied?.offset ?? 0) + list.count : 0;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-xl font-semibold">記憶の一覧</h1>
        {session.isAdmin && (
          <Button asChild size="sm">
            <a href="/admin/memories/new">記憶を作る</a>
          </Button>
        )}
      </div>

      <Card className="py-4">
        <CardContent className="px-4">
          <form onSubmit={onSubmit} className="grid grid-cols-1 gap-4 md:grid-cols-4">
            <Field label="プロジェクト" htmlFor="f-project">
              <NativeSelect id="f-project" value={form.project} onChange={(e) => set('project', e.target.value)}>
                <option value="">すべて</option>
                {projectIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="スコープ" htmlFor="f-scope">
              <NativeSelect id="f-scope" value={form.scope} onChange={(e) => set('scope', e.target.value)}>
                <option value="">すべて</option>
                {Object.entries(SCOPE_LABELS).map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="種類" htmlFor="f-type">
              <NativeSelect id="f-type" value={form.type} onChange={(e) => set('type', e.target.value)}>
                <option value="">すべて</option>
                {Object.entries(TYPE_LABELS).map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="カテゴリ" htmlFor="f-category">
              <NativeSelect id="f-category" value={form.category} onChange={(e) => set('category', e.target.value)}>
                <option value="">すべて</option>
                {categoryOptions.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="タグ" htmlFor="f-tag">
              <Input id="f-tag" value={form.tag} onChange={(e) => set('tag', e.target.value)} placeholder="例: api" />
            </Field>
            <Field label="キーワード" htmlFor="f-q" className="md:col-span-2">
              <Input id="f-q" value={form.q} onChange={(e) => set('q', e.target.value)} placeholder="本文・タグに含まれる語" />
            </Field>
            <div className="flex items-end gap-4">
              <Label className="h-9">
                <Checkbox
                  checked={form.includeDeprecated}
                  onChange={(e) => set('includeDeprecated', e.target.checked)}
                />
                廃止済みを含む
              </Label>
            </div>
            <div className="flex gap-2 md:col-span-4">
              <Button type="submit">絞り込む</Button>
              <Button type="button" variant="outline" onClick={() => apply(EMPTY_FILTERS)}>
                条件を消す
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {list && (
        <div className="flex flex-col gap-3">
          <p className="text-muted-foreground text-sm" data-testid="list-count">
            {list.total} 件{list.total > 0 && `中 ${from}〜${to} 件目`}
            {loading && '（読み込み中…）'}
          </p>
          <Card className="py-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-px">作成日時</TableHead>
                  <TableHead className="w-px">種類</TableHead>
                  <TableHead className="w-px">スコープ</TableHead>
                  <TableHead className="w-px">カテゴリ</TableHead>
                  <TableHead>内容</TableHead>
                  <TableHead className="w-56">タグ</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.memories.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-muted-foreground py-6 text-center">
                      条件に合う記憶はありません
                    </TableCell>
                  </TableRow>
                )}
                {list.memories.map((m) => (
                  <TableRow key={m.id} data-testid="memory-row" className="[&>td]:py-3 [&>td]:align-top">
                    <TableCell className="text-muted-foreground whitespace-nowrap"><DateTimeLines value={m.created_at} /></TableCell>
                    <TableCell className="whitespace-nowrap">{TYPE_LABELS[m.type] ?? m.type}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      {SCOPE_LABELS[m.scope] ?? m.scope}
                      {m.scope_id && <span className="text-muted-foreground block text-xs">{m.scope_id}</span>}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{m.category ?? '—'}</TableCell>
                    <TableCell className="min-w-64 whitespace-normal">
                      <a href={`/memories/${encodeURIComponent(m.id)}`} className="hover:underline">
                        {preview(m)}
                      </a>
                      <div className="mt-1 flex gap-1 empty:hidden">
                        {m.deprecated && <Badge variant="destructive">廃止</Badge>}
                        {m.review_flag && <Badge variant="outline">要確認</Badge>}
                        {m.provisional && <Badge variant="outline">暫定</Badge>}
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        {m.tags.map((t) => (
                          <Badge key={t} variant="secondary">
                            {t}
                          </Badge>
                        ))}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
          <div className="flex gap-2">
            <Button
              variant="outline"
              disabled={!applied || applied.offset === 0 || loading}
              onClick={() => applied && apply({ ...applied, offset: Math.max(0, applied.offset - PAGE_SIZE) })}
            >
              前へ
            </Button>
            <Button
              variant="outline"
              disabled={!applied || list.next_offset === null || loading}
              onClick={() => applied && list.next_offset !== null && apply({ ...applied, offset: list.next_offset })}
            >
              次へ
            </Button>
          </div>
        </div>
      )}
      {!list && !error && <p className="text-muted-foreground text-sm">読み込み中…</p>}
    </div>
  );
}

function Field({
  label,
  htmlFor,
  className,
  children,
}: {
  label: string;
  htmlFor: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex flex-col gap-2 ${className ?? ''}`}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  );
}
