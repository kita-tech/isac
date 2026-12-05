// ログイン: API キーを入れる。キーはサーバー側で暗号化したクッキーに入り、ブラウザの JavaScript からは読めない
import * as React from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError, fetchJson } from '@/lib/api';
import { safeNext } from '@/lib/filters';

function nextPath(): string {
  return safeNext(new URLSearchParams(window.location.search).get('next'));
}

export default function LoginPage() {
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  // 画面が動き出す（React が読み込まれる）までは送らせない。先に押されると、ブラウザがフォームをそのまま送ってしまう
  const [ready, setReady] = React.useState(false);

  // もうログインしていれば、戻り先へ
  React.useEffect(() => {
    setReady(true);
    fetchJson('/api/session', {}, () => {})
      .then(() => window.location.replace(nextPath()))
      .catch(() => {});
  }, []);

  // 入力欄は React の状態に持たない（画面が動き出す前に入れた文字も、送るときにそのまま読む）
  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const form = e.currentTarget;
    const apiKey = String(new FormData(form).get('apiKey') ?? '');
    if (!apiKey.trim()) {
      setError('API キーを入力してください');
      return;
    }
    setBusy(true);
    try {
      await fetchJson(
        '/api/login',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey }) },
        () => {},
      );
      form.reset();
      window.location.assign(nextPath());
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401 ? 'API キーが正しくありません' : err instanceof Error ? err.message : String(err),
      );
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/30 px-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>ISAC 管理画面</CardTitle>
          <CardDescription>Memory Service の API キーでログインします。</CardDescription>
        </CardHeader>
        <CardContent>
          {/* method・action は、万一 React より先に送られたときに、キーを URL（履歴・ログ）に載せないため */}
          <form onSubmit={onSubmit} method="post" action="/api/login" className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="api-key">API キー</Label>
              <Input
                id="api-key"
                name="apiKey"
                type="password"
                autoComplete="off"
                autoFocus
              />
            </div>
            {error && (
              <Alert variant="destructive" data-testid="login-error">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <Button type="submit" disabled={!ready || busy}>
              {busy ? 'ログイン中…' : 'ログイン'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
