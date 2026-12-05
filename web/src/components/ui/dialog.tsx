// 確認・キーの表示に使う簡単なダイアログ（Radix を足さず、素の要素で shadcn/ui の Dialog と同じ見た目にした）。
// open のときだけ描く。Esc と背景のクリックで onClose（closable が false の間は閉じない）。
import * as React from 'react';
import { cn } from '@/lib/utils';

export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  closable = true,
  className,
  testId,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  closable?: boolean;
  className?: string;
  testId?: string;
}) {
  const titleId = React.useId();
  const panelRef = React.useRef<HTMLDivElement>(null);

  // onClose・closable は描くたびに変わりうるので ref で読む（効果を毎回やり直して、中の入力欄からフォーカスを奪わないため）
  const latest = React.useRef({ onClose, closable });
  latest.current = { onClose, closable };

  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && latest.current.closable) latest.current.onClose();
    };
    window.addEventListener('keydown', onKey);
    panelRef.current?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && closable) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid={testId}
        className={cn('bg-background flex w-full max-w-lg flex-col gap-4 rounded-lg border p-6 shadow-lg outline-none', className)}
      >
        <div className="flex flex-col gap-2">
          <h2 id={titleId} className="text-lg font-semibold">
            {title}
          </h2>
          {description && <div className="text-muted-foreground text-sm">{description}</div>}
        </div>
        {children}
        {footer && <div className="flex flex-wrap justify-end gap-2">{footer}</div>}
      </div>
    </div>
  );
}
