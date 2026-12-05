// すべての画面の外枠。Tailwind CSS（shadcn/ui のテーマ）を読み込む
import '../src/styles.css';
import type * as React from 'react';

export default function Layout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
