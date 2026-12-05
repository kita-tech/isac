// プロジェクトを一覧（GET /projects）から選ぶか、ID を手で入力する欄。
// GET /projects は記憶が 1 件以上あるプロジェクトしか返さないので、記憶の無いプロジェクトは手入力で指定する。
import * as React from 'react';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { memoryGet } from '@/lib/api';
import type { Project } from '@/lib/types';

const MANUAL = '__manual__';

/** GET /projects の ID の一覧（失敗したら空。手入力はできる）。 */
export function useProjectIds(): string[] {
  const [ids, setIds] = React.useState<string[]>([]);
  React.useEffect(() => {
    memoryGet<Project[]>('/projects')
      .then((p) => setIds(Array.isArray(p) ? p.map((x) => x.project_id) : []))
      .catch(() => setIds([]));
  }, []);
  return ids;
}

/** 選んだ（入力した）プロジェクトの ID を onChange で返す（前後の空白は除く。未選択は ''）。 */
export function ProjectPicker({
  id,
  projectIds,
  onChange,
  disabled,
  initialValue = '',
}: {
  id: string;
  projectIds: string[];
  onChange: (projectId: string) => void;
  disabled?: boolean;
  /** 最初に選んでおく ID（一覧に無ければ手入力の欄に入れる） */
  initialValue?: string;
}) {
  const startManual = initialValue !== '' && !projectIds.includes(initialValue);
  const [selected, setSelected] = React.useState(startManual ? MANUAL : initialValue);
  const [manual, setManual] = React.useState(startManual ? initialValue : '');

  function update(sel: string, text: string) {
    setSelected(sel);
    setManual(text);
    onChange(sel === MANUAL ? text.trim() : sel);
  }

  return (
    <div className="flex flex-col gap-2 sm:flex-row">
      <NativeSelect
        id={id}
        value={selected}
        disabled={disabled}
        onChange={(e) => update(e.target.value, manual)}
        className="sm:max-w-xs"
      >
        <option value="">選んでください</option>
        {projectIds.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
        <option value={MANUAL}>ID を入力する…</option>
      </NativeSelect>
      {selected === MANUAL && (
        <Input
          aria-label="プロジェクトの ID"
          data-testid={`${id}-manual`}
          value={manual}
          disabled={disabled}
          onChange={(e) => update(MANUAL, e.target.value)}
          placeholder="例: my-project"
          className="sm:max-w-xs"
        />
      )}
    </div>
  );
}
