// エクスポート・インポート（管理者だけ）。
// エクスポート: プロジェクトを選び、GET /export/{project_id} の応答を isac-export-<project_id>-<YYYYMMDD>.json として保存する（ブラウザの中で作る）。
// インポート: ファイル → 取り込み先 → 確認 → 200 件ずつ POST /projects/{project_id}/import（進み具合を出す）→ 結果。
// 途中で失敗したら、どこまで入ったかを出す（重複は飛ばされるので、同じファイルをもう一度取り込めば続きから入る）。
import * as React from 'react';
import { AdminOnly, ErrorAlert, errorText } from '@/components/admin-only';
import { AppShell } from '@/components/app-shell';
import { ProjectPicker, useProjectIds } from '@/components/project-picker';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { memoryGet, memorySend } from '@/lib/api';
import { exportFileName, type ImportResult, type ImportRun, readExportFile, runImport } from '@/lib/import';

export default function TransferPage() {
  return (
    <AppShell>
      <AdminOnly>
        <div className="flex flex-col gap-6">
          <h1 className="text-xl font-semibold">エクスポート・インポート</h1>
          <p className="text-muted-foreground text-sm">
            プロジェクトの記憶を、別のサーバーや別のプロジェクトに移す・渡すための機能です（バックアップではありません。廃止済みの記憶は書き出しません）。
          </p>
          <ExportCard />
          <ImportCard />
        </div>
      </AdminOnly>
    </AppShell>
  );
}

function ExportCard() {
  const projectIds = useProjectIds();
  const [project, setProject] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<string | null>(null);

  async function onExport() {
    if (!project) {
      setError('プロジェクトを選んでください');
      return;
    }
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const data = await memoryGet<{ count?: number }>(`/export/${encodeURIComponent(project)}`);
      const name = exportFileName(project);
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDone(`${name} を保存しました（${data.count ?? 0} 件。全体共有の記憶を含みます）`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>エクスポート</CardTitle>
        <CardDescription>そのプロジェクトの記憶と全体共有の記憶を、JSON ファイルとして保存します。</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <Label htmlFor="export-project">プロジェクト</Label>
          <ProjectPicker id="export-project" projectIds={projectIds} onChange={setProject} disabled={busy} />
        </div>
        <div>
          <Button onClick={onExport} disabled={busy || !project}>
            {busy ? '書き出しています…' : 'エクスポートする'}
          </Button>
        </div>
        <ErrorAlert message={error} testId="export-error" />
        {done && (
          <Alert data-testid="export-done">
            <AlertDescription>{done}</AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}

type LoadedFile = { name: string; memories: unknown[]; projectCount: number; otherScopeCount: number };
type Step = 'select' | 'confirm' | 'running' | 'finished';

function ImportCard() {
  const projectIds = useProjectIds();
  const [file, setFile] = React.useState<LoadedFile | null>(null);
  const [fileError, setFileError] = React.useState<string | null>(null);
  const [target, setTarget] = React.useState('');
  const [step, setStep] = React.useState<Step>('select');
  const [progress, setProgress] = React.useState<{ done: number; total: number }>({ done: 0, total: 0 });
  const [run, setRun] = React.useState<ImportRun | null>(null);
  // 取り込み先の欄を作り直して空にするための key
  const [pickerKey, setPickerKey] = React.useState(0);
  const fileInput = React.useRef<HTMLInputElement>(null);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    setFile(null);
    setFileError(null);
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const r = readExportFile(await f.text());
      setFile({ name: f.name, ...r });
    } catch (err) {
      setFileError(errorText(err));
    }
  }

  async function onImport() {
    if (!file || !target) return;
    setStep('running');
    setRun(null);
    const r = await runImport(
      file.memories,
      // 401 でもログイン画面へ移らない（「◯件目まで入りました」を出すため。runImport がログインし直す文にする）
      (chunk) => memorySend<ImportResult>('POST', `/projects/${encodeURIComponent(target)}/import`, { memories: chunk }, () => {}),
      (done, total) => setProgress({ done, total }),
    );
    setRun(r);
    setStep('finished');
  }

  function reset() {
    setFile(null);
    setFileError(null);
    setTarget('');
    setRun(null);
    setStep('select');
    setProgress({ done: 0, total: 0 });
    setPickerKey((k) => k + 1);
    if (fileInput.current) fileInput.current.value = '';
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>インポート</CardTitle>
        <CardDescription>
          エクスポートしたファイルの中のプロジェクトの記憶を、新しい記憶として取り込み先のプロジェクトに追加します（既存の記憶は上書きしません。全体共有・チームの記憶は取り込みません）。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {step === 'select' && (
          <>
            <div className="flex flex-col gap-2">
              <Label htmlFor="import-file">1. ファイル</Label>
              <input
                id="import-file"
                ref={fileInput}
                type="file"
                accept="application/json,.json"
                onChange={onFile}
                className="text-sm file:mr-3 file:rounded-md file:border file:bg-transparent file:px-3 file:py-1"
              />
            </div>
            <ErrorAlert message={fileError} testId="import-file-error" />
            {file && (
              <p className="text-muted-foreground text-sm" data-testid="import-file-summary">
                {file.memories.length} 件（うちプロジェクトの記憶 {file.projectCount} 件）
              </p>
            )}
            <div className="flex flex-col gap-2">
              <Label htmlFor="import-target">2. 取り込み先のプロジェクト</Label>
              <ProjectPicker key={pickerKey} id="import-target" projectIds={projectIds} onChange={setTarget} initialValue={target} />
            </div>
            <div>
              <Button disabled={!file || !target} onClick={() => setStep('confirm')}>
                確認へ
              </Button>
            </div>
          </>
        )}

        {step === 'confirm' && file && (
          <>
            <dl className="grid grid-cols-[14rem_1fr] gap-x-4 gap-y-2 text-sm" data-testid="import-confirm">
              <dt className="text-muted-foreground">ファイル</dt>
              <dd className="break-all">{file.name}</dd>
              <dt className="text-muted-foreground">ファイルの件数</dt>
              <dd>{file.memories.length} 件</dd>
              <dt className="text-muted-foreground">うちプロジェクトの記憶</dt>
              <dd>{file.projectCount} 件</dd>
              <dt className="text-muted-foreground">全体共有・チームの記憶（取り込まない）</dt>
              <dd>{file.otherScopeCount} 件</dd>
              <dt className="text-muted-foreground">取り込み先</dt>
              <dd className="font-mono break-all">{target}</dd>
            </dl>
            <div className="flex gap-2">
              <Button onClick={onImport}>取り込む</Button>
              <Button variant="outline" onClick={() => setStep('select')}>
                戻る
              </Button>
            </div>
          </>
        )}

        {step === 'running' && (
          <div className="flex flex-col gap-2" data-testid="import-progress">
            <p className="text-sm">
              取り込んでいます… {progress.done} / {progress.total} 件
            </p>
            <div className="bg-muted h-2 w-full overflow-hidden rounded">
              <div
                className="bg-primary h-full transition-all"
                style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }}
              />
            </div>
            <p className="text-muted-foreground text-xs">終わるまでこの画面を閉じないでください。</p>
          </div>
        )}

        {step === 'finished' && run && (
          <>
            {!run.ok && (
              <Alert variant="destructive" data-testid="import-failed">
                <AlertDescription>
                  <p>{run.error}</p>
                  <p>{run.done}件目まで入りました。同じファイルをもう一度取り込むと続きから入ります</p>
                </AlertDescription>
              </Alert>
            )}
            {run.ok && (
              <Alert data-testid="import-done">
                <AlertDescription>取り込みが終わりました（取り込み先: {target}）</AlertDescription>
              </Alert>
            )}
            <ImportResultView result={run.result} />
            <div>
              <Button variant="outline" onClick={reset}>
                別のファイルを取り込む
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ImportResultView({ result }: { result: ImportResult }) {
  const rows: Array<[string, number, string]> = [
    ['追加した', result.imported, 'imported'],
    ['重複で飛ばした', result.skipped_duplicate, 'skipped_duplicate'],
    ['全体共有・チームなので飛ばした', result.skipped_scope, 'skipped_scope'],
    ['形が合わず飛ばした', result.skipped_invalid, 'skipped_invalid'],
    ['長さの上限を超えて飛ばした', result.skipped_too_long.length, 'skipped_too_long'],
  ];
  return (
    <div className="flex flex-col gap-2" data-testid="import-result">
      <dl className="grid grid-cols-[14rem_1fr] gap-x-4 gap-y-2 text-sm">
        {rows.map(([label, n, key]) => (
          <React.Fragment key={key}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd data-testid={`result-${key}`}>{n} 件</dd>
          </React.Fragment>
        ))}
      </dl>
      {result.skipped_too_long.length > 0 && (
        <p className="text-muted-foreground text-xs break-all">
          長さの上限を超えた記憶の元の ID: {result.skipped_too_long.map((id) => id ?? '（ID なし）').join(', ')}
        </p>
      )}
    </div>
  );
}
