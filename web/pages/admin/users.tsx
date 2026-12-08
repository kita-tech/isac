// ユーザー（管理者だけ）: 一覧（最終アクセス日時）・作成（キーを一度だけ表示）・編集（チーム・権限）・削除・キーの再発行・
// プロジェクトのメンバーにする／外す。新しいキーは React の状態にだけ置き、ダイアログを閉じたら消す（保存しない・URL に載せない）。
// 自分の行にはキーの再発行と削除を出さない（再発行すると今のセッションがすぐ使えなくなり、削除は Memory Service が断るため）。
import * as React from 'react';
import { AdminOnly, ErrorAlert, errorText } from '@/components/admin-only';
import { AppShell, useSession } from '@/components/app-shell';
import { DateTimeLines } from '@/components/date-time';
import { ProjectPicker, useProjectIds } from '@/components/project-picker';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { memoryGet, memorySend } from '@/lib/api';
import { isEmailUserId, isSelfRow, normalizeUserId } from '@/lib/users';

/** 新しいキーを見せるときの注意の文言。 */
const NEW_KEY_NOTICE = 'このキーは今だけ表示されます。本人にだけ渡してください';

type User = { id: string; team_id: string | null; role: string; created_at: string; last_accessed_at: string | null };
type Team = { id: string; name: string; created_at: string };
type Member = { user_id: string; role: string; created_at: string; team_id: string | null };

const ROLES: Array<[string, string]> = [
  ['admin', '管理者（admin）'],
  ['member', 'メンバー（member）'],
  ['viewer', '閲覧のみ（viewer）'],
];
const ROLE_LABELS = Object.fromEntries(ROLES);

export default function UsersPage() {
  return (
    <AppShell>
      <AdminOnly>
        <UsersView />
      </AdminOnly>
    </AppShell>
  );
}

function UsersView() {
  const session = useSession();
  const [users, setUsers] = React.useState<User[] | null>(null);
  const [teams, setTeams] = React.useState<Team[]>([]);
  const [error, setError] = React.useState<string | null>(null);
  const [reloadKey, setReloadKey] = React.useState(0);
  // 新しいキー（作成・再発行の直後だけ）。ダイアログを閉じたら null にする
  const [newKey, setNewKey] = React.useState<{ userId: string; apiKey: string; created: boolean } | null>(null);
  const [editing, setEditing] = React.useState<User | null>(null);
  const [deleting, setDeleting] = React.useState<User | null>(null);
  const [regenerating, setRegenerating] = React.useState<User | null>(null);

  React.useEffect(() => {
    setError(null);
    memoryGet<{ users: User[] }>('/admin/users')
      .then((r) => setUsers(r.users ?? []))
      .catch((e: unknown) => setError(errorText(e)));
  }, [reloadKey]);
  React.useEffect(() => {
    memoryGet<{ teams: Team[] }>('/admin/teams')
      .then((r) => setTeams(r.teams ?? []))
      .catch(() => setTeams([]));
  }, []);

  const reload = () => setReloadKey((k) => k + 1);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-semibold">ユーザー</h1>

      <CreateUserCard
        teams={teams}
        onCreated={(userId, apiKey) => {
          setNewKey({ userId, apiKey, created: true });
          reload();
        }}
      />

      <Card className="py-0">
        <ErrorAlert message={error} />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>ID</TableHead>
              <TableHead>チーム</TableHead>
              <TableHead>権限</TableHead>
              <TableHead>作成日時</TableHead>
              <TableHead>最終アクセス日時</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users === null && !error && (
              <TableRow>
                <TableCell colSpan={6} className="text-muted-foreground py-6 text-center">
                  読み込み中…
                </TableCell>
              </TableRow>
            )}
            {users?.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="text-muted-foreground py-6 text-center">
                  ユーザーはいません
                </TableCell>
              </TableRow>
            )}
            {users?.map((u) => {
              const self = isSelfRow(session, u.id);
              return (
                <TableRow key={u.id} data-testid="user-row" data-user-id={u.id}>
                  <TableCell className="font-mono">
                    {u.id}
                    {self && (
                      <Badge variant="outline" className="ml-2">
                        自分
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>{u.team_id ?? '—'}</TableCell>
                  <TableCell>{ROLE_LABELS[u.role] ?? u.role}</TableCell>
                  <TableCell className="text-muted-foreground whitespace-nowrap"><DateTimeLines value={u.created_at} /></TableCell>
                  <TableCell className="text-muted-foreground whitespace-nowrap" data-testid="last-accessed">
                    {u.last_accessed_at ? <DateTimeLines value={u.last_accessed_at} /> : '使われていない'}
                  </TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-2">
                      <Button variant="outline" size="sm" onClick={() => setEditing(u)}>
                        編集
                      </Button>
                      {!self && (
                        <Button variant="outline" size="sm" onClick={() => setRegenerating(u)}>
                          キーの再発行
                        </Button>
                      )}
                      {!self && (
                        <Button variant="destructive" size="sm" onClick={() => setDeleting(u)}>
                          削除
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>

      <MembersCard users={users ?? []} />

      {editing && (
        <EditUserDialog
          user={editing}
          teams={teams}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title="ユーザーを削除しますか"
          description={`ユーザー「${deleting.id}」と、そのプロジェクトのメンバー情報を消します。この人が書いた記憶は残ります。元に戻せません。`}
          confirmLabel="削除する"
          destructive
          testId="delete-user-dialog"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await memorySend('DELETE', `/admin/users/${encodeURIComponent(deleting.id)}`);
            setDeleting(null);
            reload();
          }}
        />
      )}
      {regenerating && (
        <ConfirmDialog
          title="キーを再発行しますか"
          description={`ユーザー「${regenerating.id}」の新しいキーを作ります。今のキーはすぐに使えなくなり、その人のログインも切れます。`}
          confirmLabel="再発行する"
          testId="regenerate-key-dialog"
          onClose={() => setRegenerating(null)}
          onConfirm={async () => {
            const r = await memorySend<{ user_id: string; api_key: string }>(
              'POST',
              `/admin/users/${encodeURIComponent(regenerating.id)}/regenerate-key`,
            );
            setRegenerating(null);
            setNewKey({ userId: r.user_id, apiKey: r.api_key, created: false });
          }}
        />
      )}
      <NewKeyDialog value={newKey} onClose={() => setNewKey(null)} />
    </div>
  );
}

function TeamSelect({
  id,
  teams,
  value,
  onChange,
  disabled,
}: {
  id: string;
  teams: Team[];
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  const ids = teams.map((t) => t.id);
  // 今のチームが一覧に無くても（チーム一覧を読めなかったときなど）選択肢に残す
  if (value && !ids.includes(value)) ids.unshift(value);
  return (
    <NativeSelect id={id} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">なし</option>
      {ids.map((t) => {
        const name = teams.find((x) => x.id === t)?.name;
        return (
          <option key={t} value={t}>
            {name && name !== t ? `${name}（${t}）` : t}
          </option>
        );
      })}
    </NativeSelect>
  );
}

function CreateUserCard({ teams, onCreated }: { teams: Team[]; onCreated: (userId: string, apiKey: string) => void }) {
  const [id, setId] = React.useState('');
  const [team, setTeam] = React.useState('');
  const [role, setRole] = React.useState('member');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const userId = normalizeUserId(id);
    if (!userId) {
      setError('ID を入力してください');
      return;
    }
    if (!isEmailUserId(userId)) {
      setError('ID はメールアドレスの形（例: alice@example.com）で入力してください');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await memorySend<{ user_id: string; api_key: string }>('POST', '/admin/users', {
        id: userId,
        team_id: team || null,
        role,
      });
      setId('');
      onCreated(r.user_id, r.api_key);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>ユーザーを作る</CardTitle>
        <CardDescription>API キーは作ったときに一度だけ表示されます。</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} className="grid grid-cols-1 items-end gap-4 md:grid-cols-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor="new-user-id">ID（メールアドレス）</Label>
            <Input
              id="new-user-id"
              // type="email" にしない（ブラウザが国際化ドメインを punycode に変えたり、入力中の空白を消したりするため）。形の検査は onSubmit で行う
              type="text"
              inputMode="email"
              autoComplete="off"
              value={id}
              disabled={busy}
              onChange={(e) => setId(e.target.value)}
              placeholder="例: alice@example.com"
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="new-user-team">チーム</Label>
            <TeamSelect id="new-user-team" teams={teams} value={team} onChange={setTeam} disabled={busy} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="new-user-role">権限</Label>
            <NativeSelect id="new-user-role" value={role} disabled={busy} onChange={(e) => setRole(e.target.value)}>
              {ROLES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </NativeSelect>
          </div>
          <Button type="submit" disabled={busy}>
            作る
          </Button>
          <div className="md:col-span-4">
            <ErrorAlert message={error} testId="create-user-error" />
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function NewKeyDialog({
  value,
  onClose,
}: {
  value: { userId: string; apiKey: string; created: boolean } | null;
  onClose: () => void;
}) {
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => setCopied(false), [value]);
  return (
    <Dialog
      open={value !== null}
      onClose={onClose}
      title={value?.created ? `ユーザー「${value.userId}」を作りました` : `ユーザー「${value?.userId}」のキーを再発行しました`}
      testId="new-key-dialog"
      closable={false}
      footer={
        <Button onClick={onClose} data-testid="close-new-key">
          閉じる
        </Button>
      }
    >
      <Alert variant="warning">
        <AlertDescription data-testid="new-key-notice">{NEW_KEY_NOTICE}</AlertDescription>
      </Alert>
      <div className="flex gap-2">
        <Input readOnly value={value?.apiKey ?? ''} className="font-mono" data-testid="new-key" onFocus={(e) => e.target.select()} />
        <Button
          variant="outline"
          onClick={() => {
            if (!value) return;
            navigator.clipboard
              .writeText(value.apiKey)
              .then(() => setCopied(true))
              .catch(() => setCopied(false));
          }}
        >
          {copied ? 'コピーしました' : 'コピー'}
        </Button>
      </div>
    </Dialog>
  );
}

function ConfirmDialog({
  title,
  description,
  confirmLabel,
  destructive,
  testId,
  onClose,
  onConfirm,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  testId?: string;
  onClose: () => void;
  /** 失敗したら例外を投げる（ダイアログの中に文を出す） */
  onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  return (
    <Dialog
      open
      onClose={onClose}
      closable={!busy}
      title={title}
      description={description}
      testId={testId}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            やめる
          </Button>
          <Button
            variant={destructive ? 'destructive' : 'default'}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await onConfirm();
              } catch (e) {
                setError(errorText(e));
                setBusy(false);
              }
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <ErrorAlert message={error} testId="dialog-error" />
    </Dialog>
  );
}

function EditUserDialog({
  user,
  teams,
  onClose,
  onSaved,
}: {
  user: User;
  teams: Team[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [team, setTeam] = React.useState(user.team_id ?? '');
  const [role, setRole] = React.useState(user.role);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await memorySend('PATCH', `/admin/users/${encodeURIComponent(user.id)}`, { team_id: team || null, role });
      onSaved();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      closable={!busy}
      title={`ユーザー「${user.id}」を編集する`}
      testId="edit-user-dialog"
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            やめる
          </Button>
          <Button disabled={busy} onClick={save}>
            保存する
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor="edit-user-team">チーム</Label>
        <TeamSelect id="edit-user-team" teams={teams} value={team} onChange={setTeam} disabled={busy} />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="edit-user-role">権限</Label>
        <NativeSelect id="edit-user-role" value={role} disabled={busy} onChange={(e) => setRole(e.target.value)}>
          {ROLES.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </NativeSelect>
      </div>
      <ErrorAlert message={error} testId="dialog-error" />
    </Dialog>
  );
}

function MembersCard({ users }: { users: User[] }) {
  const projectIds = useProjectIds();
  const [project, setProject] = React.useState('');
  const [members, setMembers] = React.useState<Member[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [reloadKey, setReloadKey] = React.useState(0);
  const [addUser, setAddUser] = React.useState('');
  const [addRole, setAddRole] = React.useState('member');
  const [busy, setBusy] = React.useState(false);
  const [removing, setRemoving] = React.useState<Member | null>(null);

  React.useEffect(() => {
    setMembers(null);
    setError(null);
    if (!project) return;
    let cancelled = false;
    // ID を手で入力している間に 1 文字ごとに読まないよう、少し待ってから読む
    const timer = setTimeout(() => {
      memoryGet<{ members: Member[] }>(`/projects/${encodeURIComponent(project)}/members`)
        .then((r) => !cancelled && setMembers(r.members ?? []))
        .catch((e: unknown) => !cancelled && setError(errorText(e)));
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [project, reloadKey]);

  async function onAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!project || !addUser) {
      setError('プロジェクトとユーザーを選んでください');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await memorySend('POST', `/projects/${encodeURIComponent(project)}/members`, { user_id: addUser, role: addRole });
      setAddUser('');
      setReloadKey((k) => k + 1);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const memberIds = new Set((members ?? []).map((m) => m.user_id));

  return (
    <Card>
      <CardHeader>
        <CardTitle>プロジェクトのメンバー</CardTitle>
        <CardDescription>
          プロジェクトを一覧から選ぶか、ID を入力します（一覧には記憶が 1 件以上あるプロジェクトだけが出ます）。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <Label htmlFor="members-project">プロジェクト</Label>
          <ProjectPicker id="members-project" projectIds={projectIds} onChange={setProject} />
        </div>
        <ErrorAlert message={error} testId="members-error" />
        {project && members && (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>ユーザー</TableHead>
                  <TableHead>チーム</TableHead>
                  <TableHead>プロジェクトでの権限</TableHead>
                  <TableHead>追加日時</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {members.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className="text-muted-foreground py-4 text-center">
                      メンバーはいません
                    </TableCell>
                  </TableRow>
                )}
                {members.map((m) => (
                  <TableRow key={m.user_id} data-testid="member-row" data-user-id={m.user_id}>
                    <TableCell className="font-mono">{m.user_id}</TableCell>
                    <TableCell>{m.team_id ?? '—'}</TableCell>
                    <TableCell>{ROLE_LABELS[m.role] ?? m.role}</TableCell>
                    <TableCell className="text-muted-foreground whitespace-nowrap"><DateTimeLines value={m.created_at} /></TableCell>
                    <TableCell className="text-right">
                      <Button variant="outline" size="sm" onClick={() => setRemoving(m)}>
                        外す
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <form onSubmit={onAdd} className="grid grid-cols-1 items-end gap-4 md:grid-cols-3">
              <div className="flex flex-col gap-2">
                <Label htmlFor="add-member-user">メンバーにするユーザー</Label>
                <NativeSelect id="add-member-user" value={addUser} disabled={busy} onChange={(e) => setAddUser(e.target.value)}>
                  <option value="">選んでください</option>
                  {users
                    .filter((u) => !memberIds.has(u.id))
                    .map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.id}
                      </option>
                    ))}
                </NativeSelect>
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="add-member-role">プロジェクトでの権限</Label>
                <NativeSelect id="add-member-role" value={addRole} disabled={busy} onChange={(e) => setAddRole(e.target.value)}>
                  {ROLES.map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <Button type="submit" disabled={busy}>
                メンバーにする
              </Button>
            </form>
          </>
        )}
      </CardContent>
      {removing && (
        <ConfirmDialog
          title="メンバーから外しますか"
          description={`「${removing.user_id}」をプロジェクト「${project}」のメンバーから外します。外すと、このプロジェクトの記憶を読めなくなります。`}
          confirmLabel="外す"
          destructive
          testId="remove-member-dialog"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await memorySend('DELETE', `/projects/${encodeURIComponent(project)}/members/${encodeURIComponent(removing.user_id)}`);
            setRemoving(null);
            setReloadKey((k) => k + 1);
          }}
        />
      )}
    </Card>
  );
}
