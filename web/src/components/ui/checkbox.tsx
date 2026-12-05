// shadcn/ui の Checkbox の見た目を、素の input[type=checkbox] で作ったもの（Radix の Checkbox の依存を増やさない）
import * as React from 'react';
import { cn } from '@/lib/utils';

function Checkbox({ className, ...props }: Omit<React.ComponentProps<'input'>, 'type'>) {
  return (
    <input
      type="checkbox"
      data-slot="checkbox"
      className={cn(
        'peer size-4 shrink-0 rounded-[4px] border border-input shadow-xs accent-primary outline-none focus-visible:ring-ring/50 focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    />
  );
}

export { Checkbox };
