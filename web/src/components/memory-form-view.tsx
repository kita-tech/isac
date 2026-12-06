// 記憶の作成・編集の入力欄（スコープ・種類・本文・見出し・要約・カテゴリ・タグ・重要度）。
// カテゴリは GET /categories から選ぶ。タグは必須（POST /store に category と tags を必ず送る）。編集ではスコープ・種類を変えられない。
import * as React from 'react';
import { ErrorAlert } from '@/components/admin-only';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { memoryGet } from '@/lib/api';
import { SCOPE_LABELS, TYPE_LABELS } from '@/lib/labels';
import { MAX_CONTENT_LENGTH, MAX_HEADLINE_LENGTH, type MemoryForm, validateMemoryForm } from '@/lib/memory-form';
import type { Categories, Memory } from '@/lib/types';

export function MemoryFormView({
  mode,
  initial,
  submitLabel,
  onSubmit,
  cancelHref,
  original,
}: {
  mode: 'create' | 'edit';
  initial: MemoryForm;
  /** 編集する元の記憶（編集では、変えた項目だけで長さの上限を見るため） */
  original?: Memory;
  submitLabel: string;
  /** 送る。失敗したら例外を投げる（文を画面に出す） */
  onSubmit: (form: MemoryForm) => Promise<void>;
  cancelHref: string;
}) {
  const [form, setForm] = React.useState<MemoryForm>(initial);
  const [categories, setCategories] = React.useState<Categories | null>(null);
  const [errors, setErrors] = React.useState<string[]>([]);
  const [submitError, setSubmitError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    memoryGet<Categories>('/categories')
      .then(setCategories)
      .catch((e: unknown) => setSubmitError(`カテゴリの一覧を読めませんでした: ${e instanceof Error ? e.message : String(e)}`));
  }, []);

  const set = <K extends keyof MemoryForm>(key: K, value: MemoryForm[K]) => setForm((f) => ({ ...f, [key]: value }));

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const v = validateMemoryForm(form, mode, original);
    setErrors(v);
    setSubmitError(null);
    if (v.length > 0) return;
    setBusy(true);
    try {
      await onSubmit(form);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const categoryOptions = categories?.categories ?? [];
  const options = form.category && !categoryOptions.includes(form.category) ? [form.category, ...categoryOptions] : categoryOptions;
  const editing = mode === 'edit';

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-5" noValidate>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Field label="スコープ" htmlFor="m-scope">
          <NativeSelect id="m-scope" value={form.scope} disabled={editing || busy} onChange={(e) => set('scope', e.target.value)}>
            {Object.entries(SCOPE_LABELS).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="スコープの ID" htmlFor="m-scope-id">
          <Input
            id="m-scope-id"
            value={form.scope === 'global' ? '' : form.scopeId}
            disabled={editing || busy || form.scope === 'global'}
            onChange={(e) => set('scopeId', e.target.value)}
            placeholder={form.scope === 'team' ? 'チームの ID' : form.scope === 'project' ? 'プロジェクトの ID' : '（全体共有には不要）'}
          />
        </Field>
        <Field label="種類" htmlFor="m-type">
          <NativeSelect id="m-type" value={form.type} disabled={editing || busy} onChange={(e) => set('type', e.target.value)}>
            {Object.entries(TYPE_LABELS).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </NativeSelect>
        </Field>
      </div>
      {editing && (
        <p className="text-muted-foreground -mt-2 text-xs">
          スコープ・種類は変えられません。変えたいときは、新しい記憶を作ってこの記憶を廃止してください。
        </p>
      )}
      <Field label={`本文（${MAX_CONTENT_LENGTH.toLocaleString()} 文字まで）`} htmlFor="m-content">
        <textarea
          id="m-content"
          value={form.content}
          disabled={busy}
          onChange={(e) => set('content', e.target.value)}
          rows={10}
          className="border-input focus-visible:border-ring focus-visible:ring-ring/50 w-full rounded-md border bg-transparent px-3 py-2 font-mono text-sm shadow-xs outline-none focus-visible:ring-[3px]"
        />
      </Field>
      <Field
        label={`見出し（${MAX_HEADLINE_LENGTH} 文字まで。1 行。${form.type === 'todo' ? '省略できる' : editing ? '本文を変えるときは必須' : '必須'}）`}
        htmlFor="m-headline"
      >
        <Input id="m-headline" value={form.headline} disabled={busy} onChange={(e) => set('headline', e.target.value)} />
      </Field>
      <Field label={editing ? '要約（500 文字まで）' : '要約（500 文字まで。空なら自動で作る）'} htmlFor="m-summary">
        <Input id="m-summary" value={form.summary} disabled={busy} onChange={(e) => set('summary', e.target.value)} />
      </Field>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Field label="カテゴリ" htmlFor="m-category">
          <NativeSelect id="m-category" value={form.category} disabled={busy} onChange={(e) => set('category', e.target.value)}>
            <option value="">選んでください</option>
            {options.map((c) => (
              <option key={c} value={c}>
                {categories?.descriptions?.[c] ? `${c}（${categories.descriptions[c]}）` : c}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="タグ（カンマ区切り。1 つ以上、10 個まで）" htmlFor="m-tags">
          <Input id="m-tags" value={form.tags} disabled={busy} onChange={(e) => set('tags', e.target.value)} placeholder="例: api, auth" />
        </Field>
        <Field label="重要度（0〜1）" htmlFor="m-importance">
          <Input
            id="m-importance"
            type="number"
            min={0}
            max={1}
            step={0.05}
            value={form.importance}
            disabled={busy}
            onChange={(e) => set('importance', e.target.value)}
          />
        </Field>
      </div>

      {errors.length > 0 && (
        <ErrorAlert
          testId="form-errors"
          message={errors.join('。')}
        />
      )}
      <ErrorAlert testId="submit-error" message={submitError} />

      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>
          {busy ? '送っています…' : submitLabel}
        </Button>
        <Button asChild variant="outline">
          <a href={cancelHref}>やめる</a>
        </Button>
      </div>
    </form>
  );
}

function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  );
}
