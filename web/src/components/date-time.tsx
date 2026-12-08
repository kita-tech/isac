import { splitDateTime } from '@/lib/labels';

/** 表の日時: 日本時間の日付と時刻を 2 行に分けて出す。空は —、読めない値はそのまま。 */
export function DateTimeLines({ value }: { value: string | null | undefined }) {
  if (!value) return <>—</>;
  const parts = splitDateTime(value);
  // 読めない値はそのまま出す。長くても列を広げすぎないように折り返す
  if (!parts) return <span className="break-all whitespace-normal">{value}</span>;
  return (
    <>
      <span className="block">{parts.date}</span>
      <span className="block text-xs">{parts.time}</span>
    </>
  );
}
